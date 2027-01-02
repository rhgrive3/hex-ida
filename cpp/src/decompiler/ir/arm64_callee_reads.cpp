#include "decompiler/ir/arm64_callee_reads.hpp"
#include "decompiler/user_context.hpp"

namespace hex::decompiler::ir {

namespace {

constexpr uint64_t kAllVec = 0xFFFFFFFF00000000ULL;
constexpr uint64_t kAllGp = 0x7FFFFFFFULL;
constexpr uint64_t kAll = kAllVec | kAllGp;
// X19-X29 and D8-D15 (bits 40..47).
constexpr uint64_t kCalleeSaved = 0x3FF80000ULL | 0x0000FF0000000000ULL;
// Entry registers a C prototype can supply, and the return address.
constexpr uint64_t kPassed = 0x1FFULL | (1ULL << 30u) | (0xFFULL << 32u);

constexpr uint32_t kMaxNodes = 2048u;
constexpr uint32_t kMaxEdges = 16384u;
constexpr uint32_t kMaxLeaders = 2048u;
constexpr uint32_t kMaxInsnsPerNode = 16384u;
constexpr uint32_t kMaxTotalSteps = 2000000u;

constexpr int32_t kNotStack = INT32_MIN;         // not derived from the entry SP
constexpr int32_t kUnknownStack = INT32_MIN + 1; // derived, offset unknown

constexpr int32_t kNoExit = INT32_MIN + 2;        // no return seen yet
constexpr int32_t kUnbounded = INT32_MAX;        // stack_hi: extent not established

inline uint64_t gp(uint32_t r) { return r < 31u ? 1ULL << r : 0ULL; }
inline uint64_t vec(uint32_t r) { return 1ULL << (32u + (r & 31u)); }

struct Node {
  uint64_t target;
  uint64_t reads;    // grows
  uint64_t written;  // registers defined on every path to a return; shrinks
  uint64_t clobbers; // callee-saved registers not restored at a return; grows
  int32_t sp_exit;   // SP change at the returns; kUnknownStack is the top
  int32_t stack_hi;  // bytes read above the entry SP; 0 = none; grows
  bool abi_stack;    // unknown AAPCS64 code gets our entry stack; grows
  bool queued;
  uint8_t entry_gp_inputs = 0u;
  uint8_t x0_ret = 0u;  // bitmask: 0=none, 1=passthrough, 2=defined, 4=unknown/poisoned
  uint8_t x1_ret = 0u;  // bitmask: 0=none, 1=passthrough, 2=defined, 4=unknown/poisoned
  uint8_t v0_ret = 0u;  // bitmask: 0=none, 1=passthrough, 2=defined, 4=unknown/poisoned
  uint8_t v0_ret_bits = 0u;  // bitmask: 1=32-bit, 2=64-bit, 4=128-bit
  uint16_t vec_arg_widths = 0u;  // 8 x 2-bit: 0=none, 1=32-bit, 2=64-bit, 3=128-bit
  bool uses_incoming_flags = false;
  bool has_calls = false;
  bool x8_stored_to = false;
  bool x8_bad_use = false;
  bool verified_noreturn = false;
  bool saw_noreturn_exit = false;
  bool saw_unknown_callee = false;
};

struct Edge {
  uint32_t callee;
  uint32_t caller;
};

struct State {
  uint64_t written;
  uint64_t clobbers;
  int32_t sp;
  int32_t off[31];
  uint8_t x0_state = 1u;  // bitmask: 1=passthrough, 2=defined, 4=unknown/poisoned
  uint8_t x1_state = 1u;  // bitmask: 1=passthrough, 2=defined, 4=unknown/poisoned
  uint8_t v0_state = 1u;  // bitmask: 1=passthrough, 2=defined, 4=unknown/poisoned
  uint8_t v0_bits = 0u;   // bitmask: 1=32-bit, 2=64-bit, 4=128-bit
  uint32_t x8_regs = 0u;  // MAY-hold incoming X8 (sret) pointer
  uint32_t off_inexact = 0u;  // bit r: off[r] is a negative upper bound, not exact
  uint64_t active_saved = 0u;    // Callee-saved reg bit r spilled and not yet reloaded on this path.
  uint64_t clobbered_slot = 0u;  // Spilled reg bit r whose spill slot was overwritten before reload.
  bool flags_defined = false;
  bool sp_dynamic_local = false;  // SP was lowered/aligned from a local (<0) frame while X29 stayed exact.
  static constexpr uint32_t kMaxNz = 4u;
  uint8_t nz_reg[kMaxNz] = {31u, 31u, 31u, 31u};  // GP regs < 31 with must-written sets when reg != 0.
  uint64_t nz_written[kMaxNz] = {0u, 0u, 0u, 0u};
};

struct Leader {
  uint64_t pc;
  State in;
  bool reached;
  bool queued;
  bool returns;       // Some path from here ends in a conforming return.
  uint32_t succ[2];
  uint64_t unpassed;  // Entry registers outside kPassed read in this block.
  uint16_t branch_in_count;
};

struct Ctx {
  hex::Arena* scratch;
  const Arm64CodeRegion* regions;
  uint32_t region_count;
  const Arm64KnownCallee* known = nullptr;
  uint32_t known_count = 0u;
  const Arm64RodataRegion* rodata = nullptr;
  uint32_t rodata_count = 0u;
  Node* nodes;
  uint32_t node_count;
  uint32_t* node_hash;  // 2 * kMaxNodes, index + 1
  Edge* edges;
  uint32_t edge_count;
  uint32_t* queue;
  uint32_t head, tail;
  uint64_t* missing;
  uint32_t missing_cap;
  uint32_t missing_count;
  uint32_t steps;
  mutable uint32_t last_region;
};

const Arm64KnownCallee* find_known(const Ctx& c, uint64_t target) {
  uint32_t lo = 0u, hi = c.known_count;
  while (lo < hi) {
    const uint32_t mid = lo + ((hi - lo) >> 1u);
    const uint64_t mt = c.known[mid].target;
    if (mt == target) return &c.known[mid];
    if (mt < target) lo = mid + 1u;
    else hi = mid;
  }
  return nullptr;
}

bool fetch(const Ctx& c, uint64_t pc, uint32_t* w) {
  if ((pc & 3u) != 0u) return false;
  for (uint32_t k = 0u; k < c.region_count; ++k) {
    // Start at the region of the previous fetch; code is mostly sequential.
    const uint32_t i = (c.last_region + k) % c.region_count;
    const Arm64CodeRegion& r = c.regions[i];
    if (pc < r.va || ((r.va & 3u) != 0u)) continue;
    const uint64_t idx = (pc - r.va) >> 2u;
    if (idx < r.count) {
      *w = r.words[idx];
      c.last_region = i;
      return true;
    }
  }
  return false;
}

void note_missing(Ctx& c, uint64_t pc) {
  for (uint32_t i = 0u; i < c.missing_count; ++i)
    if (c.missing[i] == pc) return;
  if (c.missing_count < c.missing_cap) c.missing[c.missing_count++] = pc;
}

void enqueue(Ctx& c, uint32_t n) {
  if (c.nodes[n].queued) return;
  c.nodes[n].queued = true;
  c.queue[c.tail] = n;
  c.tail = (c.tail + 1u) % (kMaxNodes + 1u);
}

uint32_t node_for(Ctx& c, uint64_t target) {
  uint32_t h = static_cast<uint32_t>((target >> 2u) * 0x9E3779B1u) % (2u * kMaxNodes);
  while (c.node_hash[h] != 0u) {
    const uint32_t i = c.node_hash[h] - 1u;
    if (c.nodes[i].target == target) return i;
    h = (h + 1u) % (2u * kMaxNodes);
  }
  if (c.node_count == kMaxNodes) return UINT32_MAX;
  const uint32_t i = c.node_count++;
  c.nodes[i] = Node{target, 0u, kAll, 0u, kNoExit, 0, false, false};
  c.node_hash[h] = i + 1u;
  enqueue(c, i);
  return i;
}

inline int32_t shifted(int32_t base, int64_t delta) {
  if (base == kNotStack || base == kUnknownStack) return base;
  const int64_t v = static_cast<int64_t>(base) + delta;
  return v > 0x3FFFFFFF || v < -0x3FFFFFFF ? kUnknownStack : static_cast<int32_t>(v);
}

inline bool is_cond_branch(DecKind k) {
  return k == DEC_B_COND || k == DEC_CBZ || k == DEC_CBNZ || k == DEC_TBZ || k == DEC_TBNZ;
}

inline bool is_authenticated(const DecInsn& d, uint8_t a, uint8_t b, uint8_t c, uint8_t e) {
  return d.kind == DEC_PAC && (d.subop == a || d.subop == b || d.subop == c || d.subop == e);
}

inline bool is_indirect_call(const DecInsn& d) {
  return d.kind == DEC_BLR || is_authenticated(d, PAC_BLRAA, PAC_BLRAB, PAC_BLRAAZ, PAC_BLRABZ);
}
inline bool is_indirect_jump(const DecInsn& d) {
  return d.kind == DEC_BR || is_authenticated(d, PAC_BRAA, PAC_BRAB, PAC_BRAAZ, PAC_BRABZ);
}
inline bool is_return(const DecInsn& d) {
  return (d.kind == DEC_RET && d.rn == 30u) || is_authenticated(d, PAC_RETAA, PAC_RETAB, PAC_RETAA, PAC_RETAB);
}

// Number of bytes a load/store accesses, or 0 when not established.
uint32_t access_bytes(uint32_t w, const DecInsn& d) {
  switch (d.kind) {
    case DEC_LDP:
    case DEC_STP: {
      const uint32_t opc = w >> 30u;
      if (((w >> 26u) & 1u) != 0u) return opc < 3u ? 8u << opc : 0u;
      return opc == 2u ? 16u : 8u;
    }
    case DEC_MEM_LOAD:
    case DEC_MEM_STORE:
      return ((w >> 26u) & 1u) != 0u && ((w >> 23u) & 1u) != 0u ? 16u : 1u << (w >> 30u);
    default:
      return 0u;
  }
}

inline uint16_t merge_vec_widths(uint16_t a, uint16_t b) {
  uint16_t out = 0u;
  for (uint32_t k = 0u; k < 8u; ++k) {
    const uint32_t shift = k * 2u;
    const uint32_t wa = (a >> shift) & 3u;
    const uint32_t wb = (b >> shift) & 3u;
    out |= static_cast<uint16_t>((wa > wb ? wa : wb) << shift);
  }
  return out;
}

inline uint8_t vec_width_from_bytes(uint32_t bytes) {
  return bytes == 4u ? 1u : (bytes == 8u ? 2u : 3u);
}

inline uint8_t vec_width_from_ftype(uint32_t ftype) {
  return ftype == 0u ? 1u : (ftype == 1u ? 2u : 3u);
}

// Conservative read width code for a V0..V7 operand: 1=32-bit, 2=64-bit, 3=128-bit.
uint8_t vec_read_width_code(uint32_t w, const DecInsn& d) {
  switch (d.kind) {
    case DEC_MEM_STORE:
      return ((w >> 26u) & 1u) ? vec_width_from_bytes(access_bytes(w, d)) : 3u;
    case DEC_STP:
      return ((w >> 26u) & 1u) ? vec_width_from_bytes(access_bytes(w, d) / 2u) : 3u;
    case DEC_FP_BINOP:
    case DEC_FP_CSEL:
    case DEC_FP_MADD:
    case DEC_FP_UNOP:
    case DEC_FP_CVT:
    case DEC_FP_CMP:
    case DEC_FP_CCMP:
      return vec_width_from_ftype((w >> 22u) & 3u);
    case DEC_FP_MOV:
      return vec_width_from_ftype((w >> 22u) & 3u);
    case DEC_FP_CVT_INT:
      return (d.subop == FP_FCVTZS || d.subop == FP_FCVTZU)
                 ? vec_width_from_ftype((w >> 22u) & 3u)
                 : 3u;
    default:
      return 3u;
  }
}

// Conservative write width code for a V0 definition: 1=32-bit, 2=64-bit, 3=128-bit.
uint8_t vec_write_width_code(uint32_t w, const DecInsn& d) {
  switch (d.kind) {
    case DEC_LDR_LIT: {
      if (!((w >> 26u) & 1u)) return 3u;
      const uint32_t opc = w >> 30u;
      return opc == 0u ? 1u : (opc == 1u ? 2u : 3u);
    }
    case DEC_MEM_LOAD:
      return ((w >> 26u) & 1u) ? vec_width_from_bytes(access_bytes(w, d)) : 3u;
    case DEC_LDP:
      return ((w >> 26u) & 1u) ? vec_width_from_bytes(access_bytes(w, d) / 2u) : 3u;
    case DEC_FP_CVT:
      return vec_width_from_ftype((w >> 15u) & 3u);
    case DEC_FP_BINOP:
    case DEC_FP_CSEL:
    case DEC_FP_MADD:
    case DEC_FP_UNOP:
    case DEC_FP_MOV:
      return vec_width_from_ftype((w >> 22u) & 3u);
    case DEC_FP_CVT_INT:
      return (d.subop == FP_SCVTF || d.subop == FP_UCVTF)
                 ? vec_width_from_ftype((w >> 22u) & 3u)
                 : 3u;
    default:
      return 3u;
  }
}

// One pass over a callee body with the current callee summaries.
struct BodyWalk {
  Ctx& c;
  Leader* leaders;
  uint32_t leader_count = 0u;
  uint32_t* hash;  // 2 * kMaxLeaders
  uint32_t* work;
  uint32_t work_head = 0u, work_tail = 0u;
  uint64_t reads = 0u;
  uint32_t current = 0u;  // Leader being walked.
  uint64_t exit_written = kAll;
  uint64_t exit_clobbers = 0u;
  uint64_t ever_clobbered_slot = 0u;
  int32_t exit_sp = kNoExit;
  uint8_t exit_x0_ret = 0u;
  uint8_t exit_x1_ret = 0u;
  uint8_t exit_v0_ret = 0u;
  uint8_t exit_v0_bits = 0u;
  uint16_t vec_arg_widths = 0u;
  bool exit_conforms = false;
  int32_t save_off[64];  // entry-SP offset of a saved callee-saved register
  static constexpr int64_t kSlots = 512;
  static constexpr uint8_t kManyOwners = 0xFFu;
  uint8_t slot_owner[kSlots]{};  // register + 1 that is spilled there
  struct JtEdge { uint32_t from; uint32_t to; };
  static constexpr uint32_t kMaxJtEdges = 512u;
  JtEdge* jt_edges = nullptr;
  uint32_t jt_edge_count = 0u;
  bool jt_edges_truncated = false;
  int32_t stack_hi = 0;
  bool abi_stack = false;
  bool uses_incoming_flags = false;
  bool has_calls = false;
  bool x8_stored_to = false;
  bool x8_bad_use = false;
  bool saw_noreturn_exit = false;
  bool saw_unknown_callee = false;
  bool failed = false;

  uint32_t find(uint64_t pc, bool add) {
    uint32_t h = static_cast<uint32_t>((pc >> 2u) * 0x9E3779B1u) % (2u * kMaxLeaders);
    while (hash[h] != 0u) {
      if (leaders[hash[h] - 1u].pc == pc) return hash[h] - 1u;
      h = (h + 1u) % (2u * kMaxLeaders);
    }
    if (!add || leader_count == kMaxLeaders) return UINT32_MAX;
    leaders[leader_count].pc = pc;
    leaders[leader_count].reached = false;
    leaders[leader_count].queued = false;
    leaders[leader_count].returns = false;
    leaders[leader_count].succ[0] = leaders[leader_count].succ[1] = UINT32_MAX;
    leaders[leader_count].unpassed = 0u;
    leaders[leader_count].branch_in_count = 0u;
    hash[h] = leader_count + 1u;
    return leader_count++;
  }

  bool single_entry_preheader(uint64_t init_pc, uint64_t header_pc) {
    if (header_pc <= init_pc || leader_count == 0u || header_pc == leaders[0].pc) return false;
    const uint32_t hl = find(header_pc, false);
    if (hl == UINT32_MAX || leaders[hl].branch_in_count != 1u) return false;
    for (uint64_t a = init_pc + 4u; a < header_pc; a += 4u) {
      if (find(a, false) != UINT32_MAX) return false;
    }
    return true;
  }

  void push(uint32_t l) {
    if (leaders[l].queued) return;
    leaders[l].queued = true;
    work[work_tail] = l;
    work_tail = (work_tail + 1u) % (kMaxLeaders + 1u);
  }

  void flow(uint64_t pc, const State& s) {
    const uint32_t l = find(pc, false);
    if (l == UINT32_MAX) {
      failed = true;
      return;
    }
    Leader& from = leaders[current];
    if (from.succ[0] == UINT32_MAX || from.succ[0] == l) from.succ[0] = l;
    else if (from.succ[1] == UINT32_MAX || from.succ[1] == l) from.succ[1] = l;
    else {
      bool seen_e = false;
      if (jt_edges) {
        for (uint32_t ei = 0u; ei < jt_edge_count; ++ei) {
          if (jt_edges[ei].from == current && jt_edges[ei].to == l) { seen_e = true; break; }
        }
      }
      if (!seen_e) {
        if (jt_edges && jt_edge_count < kMaxJtEdges) jt_edges[jt_edge_count++] = JtEdge{current, l};
        else jt_edges_truncated = true;
      }
    }
    Leader& t = leaders[l];
    if (!t.reached) {
      t.in = s;
      t.reached = true;
      push(l);
      return;
    }
    bool changed = false;
    const uint64_t w = t.in.written & s.written;
    if (w != t.in.written) {
      t.in.written = w;
      changed = true;
    }
    if ((s.clobbers & ~t.in.clobbers) != 0u) {
      t.in.clobbers |= s.clobbers;
      changed = true;
    }
    if ((s.active_saved & ~t.in.active_saved) != 0u) {
      t.in.active_saved |= s.active_saved;
      changed = true;
    }
    if ((s.clobbered_slot & ~t.in.clobbered_slot) != 0u) {
      t.in.clobbered_slot |= s.clobbered_slot;
      changed = true;
    }
    if (t.in.sp_dynamic_local && !s.sp_dynamic_local) {
      t.in.sp_dynamic_local = false;
      changed = true;
    }
    for (uint32_t ni = 0u; ni < State::kMaxNz; ++ni) {
      if (t.in.nz_reg[ni] == 31u) continue;
      bool matched = false;
      for (uint32_t nj = 0u; nj < State::kMaxNz; ++nj) {
        if (s.nz_reg[nj] == t.in.nz_reg[ni]) {
          matched = true;
          const uint64_t nw = t.in.nz_written[ni] & s.nz_written[nj];
          if (nw != t.in.nz_written[ni]) {
            t.in.nz_written[ni] = nw;
            changed = true;
          }
          break;
        }
      }
      if (!matched) {
        t.in.nz_reg[ni] = 31u;
        t.in.nz_written[ni] = 0u;
        changed = true;
      }
    }
    auto join = [&](int32_t& a, int32_t b) {
      if (a == b || a == kUnknownStack) return;
      a = kUnknownStack;
      changed = true;
    };
    join(t.in.sp, s.sp);
    for (uint32_t r = 0u; r < 31u; ++r) {
      const int32_t a = t.in.off[r], b = s.off[r];
      const uint32_t bit = 1u << r;
      if (a == b) {
        if ((s.off_inexact & bit) != 0u && (t.in.off_inexact & bit) == 0u) {
          t.in.off_inexact |= bit;
          changed = true;
        }
        continue;
      }
      if (a == kUnknownStack) continue;
      // For non-FP GP regs, joining a local-frame pointer (< 0) with kNotStack
      // or another local-frame pointer (< 0) soundly preserves the max negative
      // upper bound (cannot reach entry stack >= 0) while marking it inexact
      // so spill_or_reload never treats it as an exact save slot.
      if (r != 29u && b != kUnknownStack) {
        const bool a_neg = (a != kNotStack && a < 0);
        const bool b_neg = (b != kNotStack && b < 0);
        if ((a == kNotStack && b_neg) || (a_neg && b == kNotStack) || (a_neg && b_neg)) {
          const int32_t merged = (a == kNotStack) ? b : (b == kNotStack) ? a : (a > b ? a : b);
          if (merged != t.in.off[r] || (t.in.off_inexact & bit) == 0u) {
            t.in.off[r] = merged;
            t.in.off_inexact |= bit;
            changed = true;
          }
          continue;
        }
      }
      t.in.off[r] = kUnknownStack;
      t.in.off_inexact |= bit;
      changed = true;
    }
    const uint8_t x0_joined = static_cast<uint8_t>(t.in.x0_state | s.x0_state);
    if (x0_joined != t.in.x0_state) {
      t.in.x0_state = x0_joined;
      changed = true;
    }
    const uint8_t x1_joined = static_cast<uint8_t>(t.in.x1_state | s.x1_state);
    if (x1_joined != t.in.x1_state) {
      t.in.x1_state = x1_joined;
      changed = true;
    }
    const uint8_t v0_joined = static_cast<uint8_t>(t.in.v0_state | s.v0_state);
    if (v0_joined != t.in.v0_state) {
      t.in.v0_state = v0_joined;
      changed = true;
    }
    const uint8_t v0b_joined = static_cast<uint8_t>(t.in.v0_bits | s.v0_bits);
    if (v0b_joined != t.in.v0_bits) {
      t.in.v0_bits = v0b_joined;
      changed = true;
    }
    const uint32_t x8_joined = t.in.x8_regs | s.x8_regs;
    if (x8_joined != t.in.x8_regs) {
      t.in.x8_regs = x8_joined;
      changed = true;
    }
    const bool fd = t.in.flags_defined && s.flags_defined;
    if (fd != t.in.flags_defined) {
      t.in.flags_defined = fd;
      changed = true;
    }
    if (changed) push(l);
  }

  void stack_unbounded() { stack_hi = kUnbounded; }

  // Entry-stack bytes reached by an access of `bytes` at base + disp.
  void touch(int32_t base, int64_t disp, uint32_t bytes) {
    if (base == kNotStack) return;
    if (base == kUnknownStack || bytes == 0u) return stack_unbounded();
    const int64_t hi = static_cast<int64_t>(base) + disp + bytes;
    if (hi <= stack_hi) return;
    stack_hi = hi >= kUnbounded ? kUnbounded : static_cast<int32_t>(hi);
  }

  // Unknown code that follows AAPCS64 reads only the arguments stored at the SP
  // of the call. They are ours only when we have no frame of our own.
  void unknown_callee(State& s, bool mark_unknown = true) {
    if (mark_unknown) saw_unknown_callee = true;
    if (!s.sp_dynamic_local && (s.sp == kUnknownStack || s.sp >= 0)) abi_stack = true;
    s.x0_state = 4u;
    s.x1_state = 4u;
    s.v0_state = 4u;
    s.v0_bits |= 4u;
    uint16_t poison_widths = 0u;
    for (uint32_t k = 0u; k < 8u; ++k) {
      if ((s.written & vec(k)) == 0u) poison_widths |= static_cast<uint16_t>(3u << (k * 2u));
    }
    vec_arg_widths = merge_vec_widths(vec_arg_widths, poison_widths);
  }

  // `s.sp` is the callee's entry SP. Its extent reaches our incoming stack if
  // it passes our own frame; an outlined `ldr x0,[sp,#0x100]; ret` can.
  void apply_callee(State& s, const Node& n) {
    const uint64_t new_reads = n.reads & ~s.written;
    reads |= new_reads;
    const uint32_t new_vec_reads = static_cast<uint32_t>((new_reads >> 32u) & 0xFFu);
    if (new_vec_reads != 0u) {
      uint16_t masked = 0u;
      for (uint32_t k = 0u; k < 8u; ++k) {
        if ((new_vec_reads & (1u << k)) != 0u) {
          const uint32_t shift = k * 2u;
          const uint32_t cw = (n.vec_arg_widths >> shift) & 3u;
          masked |= static_cast<uint16_t>((cw != 0u ? cw : 3u) << shift);
        }
      }
      vec_arg_widths = merge_vec_widths(vec_arg_widths, masked);
    }
    // An outlined `ldr x0,[x29,#16]; ret`, or the same with X9 = SP, reaches
    // our incoming stack. X0-X8 carry pointers to local objects.
    for (uint32_t r = 9u; r < 30u; ++r)
      if (((n.reads >> r) & 1ULL) && s.off[r] != kNotStack) stack_unbounded();
    s.written |= n.written;
    s.clobbers |= n.clobbers;
    s.x0_state = n.x0_ret;
    s.x1_state = n.x1_ret;
    s.v0_state = n.v0_ret;
    s.v0_bits = n.v0_ret_bits;
    if (n.uses_incoming_flags) uses_incoming_flags = true;
    s.flags_defined = false;
    if (n.verified_noreturn) {
      if (n.abi_stack) unknown_callee(s);
      if (n.stack_hi == kUnbounded) {
        stack_unbounded();
      } else if (n.stack_hi > 0) {
        touch(s.sp, 0, static_cast<uint32_t>(n.stack_hi));
        stored(s, s.sp, static_cast<uint32_t>(n.stack_hi), kManyOwners);
      }
      return;
    }
    if (n.saw_unknown_callee) saw_unknown_callee = true;
    if (n.abi_stack) unknown_callee(s);
    if (n.stack_hi == kUnbounded) {
      stack_unbounded();
    } else if (n.stack_hi > 0) {
      touch(s.sp, 0, static_cast<uint32_t>(n.stack_hi));
      stored(s, s.sp, static_cast<uint32_t>(n.stack_hi), kManyOwners);
    }
    if (n.sp_exit == kUnknownStack) s.sp = kUnknownStack;
    else if (n.sp_exit != kNoExit) s.sp = shifted(s.sp, n.sp_exit);
    for (uint32_t r = 0u; r < 31u; ++r) {
      const uint64_t b = 1ULL << r;
      if (((b & kCalleeSaved) ? n.clobbers : n.written) & b) {
        s.off[r] = kNotStack;
        s.off_inexact &= ~(1u << r);
      }
    }
  }

  void apply_known_callee(State& s, const Arm64KnownCallee& k) {
    if (k.darwin_variadic && !s.sp_dynamic_local && (s.sp == kUnknownStack || s.sp >= 0)) {
      abi_stack = true;
    }
    const uint64_t new_reads = k.reads & ~s.written;
    reads |= new_reads;
    const uint32_t new_vec_reads = static_cast<uint32_t>((new_reads >> 32u) & 0xFFu);
    if (new_vec_reads != 0u) {
      uint16_t masked = 0u;
      for (uint32_t j = 0u; j < 8u; ++j)
        if ((new_vec_reads & (1u << j)) != 0u) masked |= static_cast<uint16_t>(3u << (j * 2u));
      vec_arg_widths = merge_vec_widths(vec_arg_widths, masked);
    }
    s.written |= k.written;
    // AAPCS64: a known callee that does not return in X0/V0 clobbers them (8u),
    // never preserves caller entry passthrough (1u). Preserve exact scalar FP
    // return width (float=1u, double=2u) when proven by the known signature.
    s.x0_state = (k.written & 1ULL) ? 2u : 8u;
    s.x1_state = (k.written & 2ULL) ? 2u : 8u;
    const bool scalar_v0 = (k.written & vec(0u)) && (k.v0_ret_bits == 1u || k.v0_ret_bits == 2u);
    s.v0_state = (k.written & vec(0u)) ? (scalar_v0 ? 2u : 4u) : 8u;
    s.v0_bits = (k.written & vec(0u)) ? (scalar_v0 ? k.v0_ret_bits : 4u) : 0u;
    s.flags_defined = false;
    for (uint32_t r = 0u; r < 31u; ++r) {
      const uint64_t b = 1ULL << r;
      if (r < 19u || (k.written & b) != 0u) {
        s.off[r] = kNotStack;
        s.off_inexact &= ~(1u << r);
      }
    }
  }

  // Registers that no prototype passes mark a fragment. After a call that
  // does not return, a landing pad (`mov x0,x20; bl _Unwind_Resume`) seems to read
  // them too, so with a proper return only blocks leading to it or to a trap
  // are asked.
  uint64_t unpassed_reads() {
    if (exit_conforms || saw_noreturn_exit) {
      for (bool changed = true; changed;) {
        changed = false;
        for (uint32_t l = leader_count; l-- > 0u;) {
          Leader& t = leaders[l];
          if (t.returns) continue;
          for (uint32_t n : t.succ)
            if (n != UINT32_MAX && leaders[n].returns) t.returns = changed = true;
        }
        for (uint32_t ei = 0u; ei < jt_edge_count; ++ei) {
          if (leaders[jt_edges[ei].to].returns && !leaders[jt_edges[ei].from].returns) {
            leaders[jt_edges[ei].from].returns = changed = true;
          }
        }
      }
    }
    uint64_t out = 0u;
    for (uint32_t l = 0u; l < leader_count; ++l)
      if (!exit_conforms || jt_edges_truncated || leaders[l].returns) out |= leaders[l].unpassed;
    return out;
  }

  // Code after a call that never returns runs on into the next function, whose
  // epilogue does not match our frame. Where another path returns properly,
  // such an unbalanced return is not one of ours. Its reads still count, and
  // so do the registers it leaves unwritten, in case it does return.
  void leave(const State& s) {
    exit_written &= s.written;
    const uint64_t eff_clob = s.clobbers | (s.clobbered_slot & kCalleeSaved);
    const bool conforms = s.sp == 0 && eff_clob == 0u;
    if (conforms) leaders[current].returns = true;
    if (exit_conforms && !conforms) return;
    if (conforms && !exit_conforms) {
      exit_conforms = true;
      exit_clobbers = 0u;
      exit_sp = kNoExit;
      exit_x0_ret = 0u;
      exit_x1_ret = 0u;
      exit_v0_ret = 0u;
      exit_v0_bits = 0u;
    }
    exit_clobbers |= eff_clob;
    exit_x0_ret |= s.x0_state;
    exit_x1_ret |= s.x1_state;
    exit_v0_ret |= s.v0_state;
    exit_v0_bits |= s.v0_bits;
    if (exit_sp == kNoExit) exit_sp = s.sp;
    else if (exit_sp != s.sp) exit_sp = kUnknownStack;
  }

  // REG-CALLEE-READS-SLOT-REUSED: `str x19,[sp,#-16]!; mov x19,#42;
  // str x0,[sp]; ldr x19,[sp],#16; ret` returns X0 in X19. Records which
  // register is spilled to each 8-byte slot below the entry SP. The walk visits
  // blocks in any order, so lost_saves() judges the slots after it. A store
  // whose offset is not known stays inside its own local object.
  void stored(State& s, int32_t at, uint32_t bytes, uint8_t owner) {
    if (at == kNotStack || at == kUnknownStack || bytes == 0u || at >= 0) return;
    const int64_t end = static_cast<int64_t>(at) + bytes;
    for (uint32_t r = 19u; r < 48u; ++r) {
      if (((s.active_saved >> r) & 1ULL) == 0u || r + 1u == owner) continue;
      if (save_off[r] == kNotStack) continue;
      const int64_t rs = save_off[r];
      if (rs < end && rs + 8 > static_cast<int64_t>(at)) s.clobbered_slot |= (1ULL << r);
    }
  }
  // When base offset is an upper bound (!rn_exact), a store may overwrite any
  // active callee-saved spill slot at or below upper_at + bytes.
  void stored_inexact(State& s, int32_t upper_at, uint32_t bytes) {
    if (upper_at == kNotStack || bytes == 0u) return;
    const int64_t end = upper_at == kUnknownStack ? 0 : static_cast<int64_t>(upper_at) + bytes;
    for (uint32_t r = 19u; r < 48u; ++r) {
      if (((s.active_saved >> r) & 1ULL) == 0u) continue;
      if (save_off[r] == kNotStack) continue;
      if (upper_at == kUnknownStack || save_off[r] < end) s.clobbered_slot |= (1ULL << r);
    }
  }

  // Moves callee-saved registers between their entry value and its spill slot.
  // A spill is no use of the caller's value, and only a reload from the same
  // slot (without intervening overwrite) undoes a clobber.
  uint64_t spill_or_reload(State& s, uint32_t reg, int32_t at, bool load) {
    const uint64_t b = 1ULL << reg;
    if (at == kNotStack || at == kUnknownStack || at >= 0) return load ? b & kCalleeSaved : 0u;
    if (load) {
      for (uint32_t r = 19u; r < 48u; ++r)
        if (r != reg && ((kCalleeSaved >> r) & 1ULL) && ((s.active_saved >> r) & 1ULL) && save_off[r] == at)
          reads |= 1ULL << r;
      if (save_off[reg] != at) return b & kCalleeSaved;
      if ((s.clobbered_slot & b) != 0u) ever_clobbered_slot |= (b & kCalleeSaved);
      const bool ok = ((s.active_saved & b) != 0u) && ((s.clobbered_slot & b) == 0u);
      s.active_saved &= ~b;
      s.clobbered_slot &= ~b;
      return ok ? 0u : b & kCalleeSaved;
    }
    if ((b & kCalleeSaved) && !(s.clobbers & b)) {
      if (save_off[reg] == kNotStack) save_off[reg] = at;
      if (save_off[reg] == at && (at % 8 == 0)) {
        s.active_saved |= b;
        s.clobbered_slot &= ~b;
        return b;
      }
      return 0u;
    }
    return 0u;
  }
};

// A pointer below the entry SP refers to a local object of this callee. Code
// compiled from C cannot reach another object from it, so passing or storing
// one does not expose the incoming arguments. A frame address that only an
// address computation splits (ADD X8,SP,#0x2000; LDR X0,[X8,#0x100]) is
// followed through State::off.
void step(const Ctx& c, uint64_t pc, BodyWalk& bw, State& s, uint32_t w, const DecInsn& d) {
  const uint32_t rd = w & 31u, rn = (w >> 5u) & 31u, rm = (w >> 16u) & 31u;
  const Arm64RegEffects e = arm64_reg_effects(w, d);
  uint64_t entry_reads = e.reads & ~s.written;
  uint64_t clobbers = e.may_write & kCalleeSaved;
  const bool pair = d.kind == DEC_LDP || d.kind == DEC_STP;
  if ((pair || d.kind == DEC_MEM_LOAD || d.kind == DEC_MEM_STORE) && d.addr_mode != ADDR_REG_OFFSET) {
    const bool load = d.kind == DEC_LDP || d.kind == DEC_MEM_LOAD;
    const bool fp = ((w >> 26u) & 1u) != 0u;
    const uint32_t bytes = access_bytes(w, d) / (pair ? 2u : 1u);
    const bool post = d.addr_mode == ADDR_POST_INDEX;
    const uint32_t regs[2] = {rd, (w >> 10u) & 31u};
    uint64_t saved = 0u, restored = 0u;
    const bool rn_exact = (rn == 31u) || ((s.off_inexact & (1u << rn)) == 0u);
    for (uint32_t k = 0u; k < (pair ? 2u : 1u); ++k) {
      const uint32_t reg = regs[k] + (fp ? 32u : 0u);
      if (!load) {
        // A register that was reloaded holds its entry value again and can be
        // spilled again, for example on a second path with its own frame.
        const int32_t store_at = shifted(rn == 31u ? s.sp : s.off[rn], (post ? 0 : d.imm_s) + bytes * static_cast<int64_t>(k));
        if (!rn_exact) {
          bw.stored_inexact(s, store_at, bytes);
        } else {
          const bool spill = bytes == 8u && ((kCalleeSaved & ~s.clobbers) >> reg) & 1u;
          bw.stored(s, store_at, bytes, spill ? static_cast<uint8_t>(reg + 1u) : BodyWalk::kManyOwners);
        }
      }
      if (!fp && regs[k] == 31u) continue;
      // AAPCS64 preserves only D8-D15, so an 8-byte slot is complete.
      const int32_t at = (bytes == 8u && rn_exact)
          ? shifted(rn == 31u ? s.sp : s.off[rn], (post ? 0 : d.imm_s) + 8 * static_cast<int64_t>(k)) : kNotStack;
      const uint64_t bit = bw.spill_or_reload(s, reg, at, load);
      if (load) restored |= bit ? 0u : 1ULL << reg;
      else saved |= bit;
    }
    // A stored address register is also a use.
    entry_reads &= ~saved | gp(rn);
    clobbers &= ~restored;
    if (load) s.clobbers &= ~(restored & kCalleeSaved);
  }
  bw.reads |= entry_reads;
  const uint32_t entry_vec_reads = static_cast<uint32_t>((entry_reads >> 32u) & 0xFFu);
  if (entry_vec_reads != 0u) {
    const uint8_t wc = vec_read_width_code(w, d);
    uint16_t masked = 0u;
    for (uint32_t k = 0u; k < 8u; ++k)
      if ((entry_vec_reads & (1u << k)) != 0u) masked |= static_cast<uint16_t>(wc << (k * 2u));
    bw.vec_arg_widths = merge_vec_widths(bw.vec_arg_widths, masked);
  }
  s.clobbers |= clobbers;

  // REG-CALLEE-READS-STORED-FRAME: `add x29,sp,#32; str x29,[sp,#16];
  // ldr x9,[sp,#16]; ldr x0,[x9]` reads our incoming stack. A slot does not
  // carry its offset, so the store is the escape. X29 is a frame address and
  // not a local object: with add x29,sp,#16 the load is ldr x0,[x9,#16].
  // STP X29,X30 is a frame record, which only an epilogue reloads. The walk
  // meets one in the next function, behind a call that does not return.
  const bool frame_record = d.kind == DEC_STP && rd == 29u && ((w >> 10u) & 31u) == 30u;
  auto store_data = [&](uint32_t r) {
    if (r == 31u || s.off[r] == kNotStack) return;
    if (s.off[r] == kUnknownStack || s.off[r] >= 0 || (r == 29u && !frame_record)) bw.stack_unbounded();
  };
  auto base_of = [&](uint32_t r) { return r == 31u ? s.sp : s.off[r]; };
  auto exact_neg_fp = [&]() {
    return s.off[29] != kNotStack && s.off[29] != kUnknownStack && s.off[29] < 0 &&
           ((s.off_inexact & (1u << 29u)) == 0u);
  };
  auto set_reg = [&](uint32_t r, int32_t v, bool sp_form, bool inexact = false) {
    if (r == 31u) {
      if (sp_form) {
        s.sp = v;
        if (v != kUnknownStack) s.sp_dynamic_local = false;
      }
      return;
    }
    s.off[r] = v;
    if (inexact && v != kNotStack) s.off_inexact |= (1u << r);
    else s.off_inexact &= ~(1u << r);
    // A new address at or above the entry SP can be used by anything.
    if (v == kUnknownStack || (v != kNotStack && v >= 0)) {
      if (r != 29u) bw.stack_unbounded();
    }
  };

  switch (d.kind) {
    case DEC_ADD_IMM:
    case DEC_SUB_IMM:
    case DEC_SP_ADD_IMM:
    case DEC_FP_FROM_SP:
    case DEC_SP_FROM_FP: {
      const int64_t imm = static_cast<int64_t>((w >> 10u) & 0xFFFu) << (((w >> 22u) & 1u) ? 12u : 0u);
      const bool sub = ((w >> 30u) & 1u) != 0u;
      const bool is64 = (w >> 31u) != 0u;
      const bool sets_flags = ((w >> 29u) & 1u) != 0u;
      int32_t v = shifted(base_of(rn), sub ? -imm : imm);
      if (!is64 && v != kNotStack) v = kUnknownStack;
      const bool src_inex = (rn != 31u) && ((s.off_inexact & (1u << rn)) != 0u);
      if (!sets_flags && rd == 31u && imm == 0 && is64 && rn < 31u && src_inex &&
          v != kNotStack && v != kUnknownStack && v < 0 && exact_neg_fp()) {
        s.sp = kUnknownStack;
        s.sp_dynamic_local = true;
      } else {
        set_reg(rd, v, !sets_flags, src_inex);
      }
      break;
    }
    case DEC_LOGIC_REG: {
      // MOV Xd,Xm keeps the offset. Any other use of a frame address (for
      // example alignment by AND) loses it.
      const bool mov = (w & 0xFFE0FFE0u) == 0xAA0003E0u;
      const int32_t m = rm == 31u ? kNotStack : s.off[rm];
      const int32_t n = rn == 31u ? kNotStack : s.off[rn];
      const bool mov_inex = mov && rm != 31u && ((s.off_inexact & (1u << rm)) != 0u);
      set_reg(rd, mov ? m : (m != kNotStack || n != kNotStack) ? kUnknownStack : kNotStack, false, mov_inex);
      break;
    }
    case DEC_LOGIC_IMM: {
      // AND SP,X9,#-16 aligns down. The result is unknown but not above X9.
      // ORR Xd,Xn,#imm on an exact 16-byte-aligned SP-relative pointer with
      // 0 < imm < 16 and (n & imm) == 0 is exact addition (n + imm) because
      // AAPCS64 guarantees entry SP is 16-byte aligned.
      const bool to_sp = ((w >> 29u) & 3u) != 3u;
      const bool is_orr64 = (w & 0xFF800000u) == 0xB2000000u;
      const int32_t n = rn == 31u ? kNotStack : s.off[rn];
      const bool rn_inex = rn != 31u && ((s.off_inexact & (1u << rn)) != 0u);
      if (is_orr64 && n != kNotStack && n != kUnknownStack && !rn_inex &&
          d.imm_u > 0u && d.imm_u < 16u &&
          (static_cast<uint32_t>(n) & static_cast<uint32_t>(d.imm_u)) == 0u) {
        set_reg(rd, n + static_cast<int32_t>(d.imm_u), to_sp);
      } else {
        const bool is_and64 = (w & 0xFF800000u) == 0x92000000u;
        const bool was_local = (s.sp != kNotStack && s.sp != kUnknownStack && s.sp < 0) || s.sp_dynamic_local;
        const bool src_local = (n != kNotStack && n != kUnknownStack && n < 0);
        set_reg(rd, n != kNotStack ? kUnknownStack : to_sp && rd == 31u ? kUnknownStack : kNotStack, to_sp);
        if (to_sp && rd == 31u && is_and64 && (was_local || src_local) && exact_neg_fp()) {
          s.sp_dynamic_local = true;
        }
      }
      break;
    }
    case DEC_COND_SEL: {
      if (d.subop == 0u) {
        const int32_t n = (rn == 31u) ? kNotStack : s.off[rn];
        const int32_t m = (rm == 31u) ? kNotStack : s.off[rm];
        const bool n_inex = (rn != 31u) && ((s.off_inexact & (1u << rn)) != 0u);
        const bool m_inex = (rm != 31u) && ((s.off_inexact & (1u << rm)) != 0u);
        if (n == kNotStack && m == kNotStack) {
          set_reg(rd, kNotStack, false);
        } else if (n == m && n != kUnknownStack) {
          set_reg(rd, n, false, n_inex || m_inex);
        } else if (n != kUnknownStack && m != kUnknownStack &&
                   (n == kNotStack || n < 0) && (m == kNotStack || m < 0)) {
          const int32_t hi = (n == kNotStack) ? m : (m == kNotStack) ? n : (n > m ? n : m);
          set_reg(rd, hi, false, true);
        } else {
          set_reg(rd, kUnknownStack, false);
        }
      } else {
        const int32_t n = (rn == 31u) ? kNotStack : s.off[rn];
        const int32_t m = (rm == 31u) ? kNotStack : s.off[rm];
        set_reg(rd, (n != kNotStack || m != kNotStack) ? kUnknownStack : kNotStack, false);
      }
      break;
    }
    case DEC_ADD_REG:
    case DEC_SUB_REG:
    case DEC_ADD_EXT:
    case DEC_SUB_EXT: {
      const bool ext = d.kind == DEC_ADD_EXT || d.kind == DEC_SUB_EXT;
      const int32_t n = rn == 31u ? (ext ? s.sp : kNotStack) : s.off[rn];
      const int32_t m = rm == 31u ? kNotStack : s.off[rm];
      const bool sets_flags = ((w >> 29u) & 1u) != 0u;
      const bool was_local_sp = (s.sp != kNotStack && s.sp != kUnknownStack && s.sp < 0) || s.sp_dynamic_local;
      // Downward-bounded local stack buffer cursor: `add rd, base_reg, idx_reg`
      // where base_reg is an exact negative local stack address, idx_reg starts
      // at 0, only decrements by 1 in the loop, and `cmp rd, lo_reg; b.ls`
      // stops before leaving [lo_reg, base_reg] <= [sp, 0).
      bool bounded_down_local = false;
      int32_t bounded_hi = kUnknownStack;
      if (d.kind == DEC_ADD_REG && !sets_flags && rd < 31u && ((w >> 31u) != 0u) &&
          ((w >> 10u) & 0x3Fu) == 0u && ((w >> 22u) & 3u) == 0u &&
          s.sp != kNotStack && s.sp != kUnknownStack && s.sp < 0) {
        uint32_t base_r = 31u, idx_r = 31u;
        int32_t base_off = kNotStack;
        if (n != kNotStack && n != kUnknownStack && n < 0 && n >= s.sp &&
            rn < 31u && ((s.off_inexact & (1u << rn)) == 0u) && m == kNotStack && rm < 31u) {
          base_r = rn; idx_r = rm; base_off = n;
        } else if (m != kNotStack && m != kUnknownStack && m < 0 && m >= s.sp &&
                   rm < 31u && ((s.off_inexact & (1u << rm)) == 0u) && n == kNotStack && rn < 31u) {
          base_r = rm; idx_r = rn; base_off = m;
        }
        if (base_r < 31u && idx_r < 31u && idx_r != rd && base_r != rd) {
          bool saw_sub1 = false;
          bool saw_cmp_bls = false;
          bool idx_zero_init = false;
          bool idx_bad_write = false;
          uint32_t found_lo_r = 31u;
          uint64_t bls_pc = 0u;
          uint64_t back_edge_target = 0u;
          uint64_t back_edge_pc = 0u;
          for (uint32_t k = 1u; k <= 8u; ++k) {
            const uint64_t fpc = pc + 4u * k;
            uint32_t fw = 0u;
            if (!fetch(c, fpc, &fw)) break;
            DecInsn fd{};
            if (!decode_arm64_for_lifting(fw, fpc, fpc, 1u, &fd)) break;
            // sub idx_r, idx_r, #1 (64-bit, imm12=1, sh=0)
            if (fw == (0xD1000400u | (idx_r << 5u) | idx_r)) {
              if (saw_sub1) { idx_bad_write = true; break; }
              saw_sub1 = true;
              continue;
            }
            // cmp rd, lo_r (subs xzr, rd, lo_r, lsl #0) followed by forward exit b.ls (cond=9)
            if ((fw & 0xFFE0FFFFu) == (0xEB00001Fu | (rd << 5u))) {
              const uint32_t lo_r = (fw >> 16u) & 31u;
              uint32_t bw_cond = 0u;
              DecInsn bcd{};
              if (lo_r < 31u && s.off[lo_r] != kNotStack && s.off[lo_r] != kUnknownStack &&
                  s.off[lo_r] >= s.sp && s.off[lo_r] <= base_off &&
                  fetch(c, fpc + 4u, &bw_cond) &&
                  (bw_cond & 0xFF00001Fu) == 0x54000009u &&
                  decode_arm64_for_lifting(bw_cond, fpc + 4u, fpc + 4u, 1u, &bcd) &&
                  bcd.target_addr > fpc + 4u) {
                saw_cmp_bls = true;
                found_lo_r = lo_r;
                bls_pc = fpc + 4u;
              }
              continue;
            }
            if (fpc == bls_pc) continue;
            // Check for backward loop branch
            if (is_cond_branch(fd.kind) && fd.target_addr < pc && pc - fd.target_addr <= 64u) {
              back_edge_target = fd.target_addr;
              back_edge_pc = fpc;
              break;
            }
            // Reject any other control flow or writes to base_r, rd, idx_r, or found_lo_r
            if (is_cond_branch(fd.kind) || fd.kind == DEC_B || fd.kind == DEC_B_TAIL ||
                fd.kind == DEC_BL || is_return(fd) || is_indirect_jump(fd)) {
              idx_bad_write = true;
              break;
            }
            const uint64_t mw = arm64_reg_effects(fw, fd).may_write;
            if ((mw & (gp(base_r) | gp(rd) | gp(idx_r))) != 0u ||
                (found_lo_r < 31u && (mw & gp(found_lo_r)) != 0u)) {
              idx_bad_write = true;
              break;
            }
          }
          if (!idx_bad_write && saw_sub1 && saw_cmp_bls && back_edge_target != 0u && found_lo_r < 31u) {
            // Verify idx_r, base_r, and found_lo_r are not written inside [back_edge_target, pc)
            for (uint64_t a = back_edge_target; a < pc; a += 4u) {
              uint32_t lw = 0u;
              DecInsn ld{};
              if (!fetch(c, a, &lw) || !decode_arm64_for_lifting(lw, a, a, 1u, &ld)) {
                idx_bad_write = true;
                break;
              }
              const uint64_t mw = arm64_reg_effects(lw, ld).may_write;
              if ((mw & (gp(idx_r) | gp(base_r) | gp(found_lo_r))) != 0u) {
                idx_bad_write = true;
                break;
              }
            }
            // Verify straight-line preheader initializes idx_r = 0 just before back_edge_target
            if (!idx_bad_write) {
              for (uint32_t k = 1u; k <= 12u; ++k) {
                const uint64_t ppc = back_edge_target - 4u * k;
                uint32_t pw = 0u;
                if (back_edge_target < 4u * k || !fetch(c, ppc, &pw)) break;
                if (pw == (0xD2800000u | idx_r) || pw == (0x52800000u | idx_r)) {
                  idx_zero_init = bw.single_entry_preheader(ppc, back_edge_target);
                  break;
                }
                DecInsn pd{};
                if (!decode_arm64_for_lifting(pw, ppc, ppc, 1u, &pd)) break;
                if (is_cond_branch(pd.kind) || pd.kind == DEC_B || pd.kind == DEC_B_TAIL ||
                    pd.kind == DEC_BL || pd.kind == DEC_BLR || pd.kind == DEC_SVC ||
                    is_return(pd) || is_indirect_jump(pd)) break;
                if ((arm64_reg_effects(pw, pd).may_write & gp(idx_r)) != 0u) break;
              }
            }
          }
          if (idx_zero_init && !idx_bad_write) {
            bounded_down_local = true;
            bounded_hi = base_off;
          }
        }
      }
      bool bounded_up_local = false;
      int32_t bounded_up_hi = 0;
      if (!bounded_down_local && d.kind == DEC_ADD_REG && !sets_flags && rd < 31u &&
          ((w >> 31u) != 0u) && ((w >> 10u) & 0x3Fu) == 0u && ((w >> 22u) & 3u) == 0u) {
        const bool n_is_local = (n != kNotStack && n != kUnknownStack && n < 0 &&
                                 s.sp != kNotStack && s.sp != kUnknownStack && s.sp < 0 && n >= s.sp &&
                                 rn < 31u && rm < 31u && (s.off_inexact & (1u << rn)) == 0u);
        const bool m_is_local = (m != kNotStack && m != kUnknownStack && m < 0 &&
                                 s.sp != kNotStack && s.sp != kUnknownStack && s.sp < 0 && m >= s.sp &&
                                 rn < 31u && rm < 31u && (s.off_inexact & (1u << rm)) == 0u);
        if ((n_is_local && m == kNotStack) || (m_is_local && n == kNotStack)) {
          const uint8_t base_r = n_is_local ? rn : rm;
          const uint8_t idx_r = n_is_local ? rm : rn;
          const int32_t base_off = n_is_local ? n : m;
          if (base_r != idx_r && rd != base_r && rd != idx_r) {
            bool saw_add_step = false;
            bool saw_cmp_exit = false;
            bool bad = false;
            uint32_t step = 0u;
            uint32_t bound = 0u;
            uint64_t back_edge_target = 0u;
            for (uint32_t k = 1u; k <= 32u; ++k) {
              const uint64_t npc = pc + 4u * k;
              uint32_t nw = 0u;
              DecInsn nd{};
              if (!fetch(c, npc, &nw) || !decode_arm64_for_lifting(nw, npc, npc, 1u, &nd)) {
                bad = true;
                break;
              }
              if (nd.kind == DEC_BL || nd.kind == DEC_BLR || nd.kind == DEC_SVC ||
                  is_return(nd) || is_indirect_jump(nd) ||
                  nd.kind == DEC_B || nd.kind == DEC_B_TAIL) {
                bad = true;
                break;
              }
              // ADD Xidx, Xidx, #step (64-bit, sh=0, imm12 in 1..16)
              if (nd.kind == DEC_ADD_IMM && ((nd.flags & DEC_FLAG_SETS_FLAGS) == 0u) && nd.width == 64u &&
                  nd.rd == idx_r && nd.rn == idx_r && ((nw >> 22u) & 1u) == 0u) {
                const uint32_t imm12 = (nw >> 10u) & 0xFFFu;
                if (!saw_add_step && imm12 >= 1u && imm12 <= 16u) {
                  saw_add_step = true;
                  step = imm12;
                  continue;
                }
                bad = true;
                break;
              }
              // CMP Xidx, #bound (SUBS XZR, Xidx, #bound, 64-bit, sh=0)
              if (nd.kind == DEC_SUB_IMM && ((nd.flags & DEC_FLAG_SETS_FLAGS) != 0u) && nd.width == 64u &&
                  nd.rd == 31u && nd.rn == idx_r && ((nw >> 22u) & 1u) == 0u) {
                const uint32_t imm12 = (nw >> 10u) & 0xFFFu;
                uint32_t bw2 = 0u;
                DecInsn bd{};
                if (saw_add_step && imm12 > 0u &&
                    fetch(c, npc + 4u, &bw2) &&
                    decode_arm64_for_lifting(bw2, npc + 4u, npc + 4u, 1u, &bd) &&
                    bd.kind == DEC_B_COND && bd.target_addr <= pc) {
                  const uint8_t cc = static_cast<uint8_t>(bw2 & 0xFu);
                  // B.NE (1) requires bound % step == 0; B.LO (3) or B.LT (11) always terminates <= bound.
                  if ((cc == 1u && (imm12 % step) == 0u) || cc == 3u || cc == 11u) {
                    saw_cmp_exit = true;
                    bound = imm12;
                    back_edge_target = bd.target_addr;
                    break;
                  }
                }
                bad = true;
                break;
              }
              if (is_cond_branch(nd.kind)) {
                bad = true;
                break;
              }
              const uint64_t mw = arm64_reg_effects(nw, nd).may_write;
              if ((mw & (gp(idx_r) | gp(base_r) | gp(rd))) != 0u) {
                bad = true;
                break;
              }
            }
            if (!bad && saw_add_step && saw_cmp_exit && back_edge_target != 0u &&
                static_cast<int64_t>(base_off) + static_cast<int64_t>(bound) <= 0) {
              // Verify idx_r and base_r are not written in [back_edge_target, pc)
              for (uint64_t a = back_edge_target; a < pc; a += 4u) {
                uint32_t lw = 0u;
                DecInsn ld{};
                if (!fetch(c, a, &lw) || !decode_arm64_for_lifting(lw, a, a, 1u, &ld)) {
                  bad = true;
                  break;
                }
                if (ld.kind == DEC_BL || ld.kind == DEC_BLR || ld.kind == DEC_SVC ||
                    is_return(ld) || is_indirect_jump(ld) ||
                    ld.kind == DEC_B || ld.kind == DEC_B_TAIL || is_cond_branch(ld.kind)) {
                  bad = true;
                  break;
                }
                const uint64_t mw = arm64_reg_effects(lw, ld).may_write;
                if ((mw & (gp(idx_r) | gp(base_r))) != 0u) {
                  bad = true;
                  break;
                }
              }
              // Verify straight-line preheader initializes idx_r = 0 just before back_edge_target
              bool idx_zero_init = false;
              if (!bad) {
                for (uint32_t k = 1u; k <= 12u; ++k) {
                  const uint64_t ppc = back_edge_target - 4u * k;
                  uint32_t pw = 0u;
                  if (back_edge_target < 4u * k || !fetch(c, ppc, &pw)) break;
                  if (pw == (0xD2800000u | idx_r) || pw == (0x52800000u | idx_r)) {
                    idx_zero_init = bw.single_entry_preheader(ppc, back_edge_target);
                    break;
                  }
                  DecInsn pd{};
                  if (!decode_arm64_for_lifting(pw, ppc, ppc, 1u, &pd)) break;
                  if (is_cond_branch(pd.kind) || pd.kind == DEC_B || pd.kind == DEC_B_TAIL ||
                      pd.kind == DEC_BL || pd.kind == DEC_BLR || pd.kind == DEC_SVC ||
                      is_return(pd) || is_indirect_jump(pd)) break;
                  if ((arm64_reg_effects(pw, pd).may_write & gp(idx_r)) != 0u) break;
                }
              }
              if (idx_zero_init && !bad) {
                const uint32_t max_idx = ((bound - 1u) / step) * step;
                bounded_up_local = true;
                bounded_up_hi = base_off + static_cast<int32_t>(max_idx);
              }
            }
          }
        }
      }
      const bool sub_stack_diff =
          d.kind == DEC_SUB_REG && !sets_flags && rd < 31u && ((w >> 31u) != 0u) &&
          n != kNotStack && n != kUnknownStack && n < 0 &&
          m != kNotStack && m != kUnknownStack && m < 0;
      if (bounded_down_local) {
        set_reg(rd, bounded_hi, false, true);
      } else if (bounded_up_local) {
        set_reg(rd, bounded_up_hi, false, true);
      } else if (sub_stack_diff) {
        set_reg(rd, kNotStack, false);
      } else {
        set_reg(rd, n != kNotStack || m != kNotStack ? kUnknownStack : kNotStack, ext && !sets_flags);
      }
      if (d.kind == DEC_SUB_EXT && !sets_flags && rd == 31u && rn == 31u && was_local_sp && exact_neg_fp()) {
        s.sp_dynamic_local = true;
      }
      break;
    }
    case DEC_MEM_LOAD:
    case DEC_MEM_STORE:
    case DEC_LDP:
    case DEC_STP: {
      const uint32_t bytes = access_bytes(w, d);
      const int32_t base = base_of(rn);
      const bool post = d.addr_mode == ADDR_POST_INDEX;
      const bool pre = d.addr_mode == ADDR_PRE_INDEX;
      if (d.addr_mode == ADDR_REG_OFFSET) {
        const bool local_obj_base =
            rn != 31u && rn != 29u &&
            base != kNotStack && base != kUnknownStack && base < 0;
        const bool non_stack_idx = (rm == 31u) || (s.off[rm] == kNotStack);
        if (base != kNotStack && !(local_obj_base && non_stack_idx)) bw.stack_unbounded();
        if (rm != 31u && s.off[rm] != kNotStack) bw.stack_unbounded();
      } else {
        bw.touch(base, post ? 0 : d.imm_s, bytes);
      }
      if ((d.kind == DEC_MEM_STORE || d.kind == DEC_STP) && ((w >> 26u) & 1u) == 0u) {
        store_data(rd);
        if (pair) store_data((w >> 10u) & 31u);
      }
      const bool rn_inex = rn != 31u && ((s.off_inexact & (1u << rn)) != 0u);
      for (uint32_t r = 0u; r < 31u; ++r) {
        if ((e.writes >> r) & 1ULL) {
          s.off[r] = kNotStack;
          s.off_inexact &= ~(1u << r);
        }
      }
      if (post || pre) {
        int32_t v = shifted(base, d.imm_s);
        bool v_inex = rn_inex;
        // Bounded post-index local stack loop: if rn points into the local frame (base < 0)
        // and advances by positive d.imm_s inside a straight-line single-block loop whose
        // back-edge is guarded by either:
        //   (a) CMP rn, xEnd; B.NE/B.LO/B.LT loop with exact local s.off[xEnd] <= 0, OR
        //   (b) SUB xCnt, xCnt, #step; CMN/CMP xCnt, #lim; B.NE loop (or SUBS xCnt, xCnt, #step; B.NE)
        //       with straight-line preheader constant init proving base + iters * d.imm_s <= 0,
        // then stabilize rn at the proven upper bound (<= 0, inexact) so the loop join stays local.
        if (post && rn != 31u && rn != 29u && !rn_inex &&
            base != kNotStack && base != kUnknownStack && base < 0 && d.imm_s > 0) {
          bool bounded_post = false;
          int32_t bounded_post_hi = base;
          bool bad = false;
          uint64_t back_edge_target = 0u;
          uint32_t end_reg = 31u;
          uint32_t cnt_reg = 31u;
          uint32_t cnt_step = 0u;
          int32_t cmp_lim = 0;
          bool is_cmn = false;
          bool is_subs_cnt = false;
          bool has_cmp = false;
          for (uint32_t k = 1u; k <= 16u; ++k) {
            const uint64_t npc = pc + 4u * k;
            uint32_t nw = 0u;
            DecInsn nd{};
            if (!fetch(c, npc, &nw) || !decode_arm64_for_lifting(nw, npc, npc, 1u, &nd)) {
              bad = true; break;
            }
            if (nd.kind == DEC_BL || nd.kind == DEC_BLR || nd.kind == DEC_SVC ||
                is_return(nd) || is_indirect_jump(nd) || nd.kind == DEC_B || nd.kind == DEC_B_TAIL) {
              bad = true; break;
            }
            // CMP rn, xEnd (SUBS XZR, rn, xEnd)
            if (nd.kind == DEC_SUB_REG && (nd.flags & DEC_FLAG_SETS_FLAGS) != 0u &&
                nd.rd == 31u && ((nw >> 31u) != 0u) && nd.rn == rn && nd.rm < 31u) {
              end_reg = nd.rm;
              has_cmp = true;
              is_subs_cnt = false;
              continue;
            }
            // SUB[S] xCnt, xCnt, #step
            if (nd.kind == DEC_SUB_IMM && nd.rd < 31u && nd.rd == nd.rn && nd.imm_s > 0 &&
                cnt_reg == 31u) {
              cnt_reg = nd.rd;
              cnt_step = static_cast<uint32_t>(nd.imm_s);
              is_subs_cnt = (nd.flags & DEC_FLAG_SETS_FLAGS) != 0u;
              if (is_subs_cnt) { has_cmp = false; end_reg = 31u; }
              continue;
            }
            // CMN/CMP xCnt, #imm12
            if ((nd.kind == DEC_ADD_IMM || nd.kind == DEC_SUB_IMM) &&
                (nd.flags & DEC_FLAG_SETS_FLAGS) != 0u && nd.rd == 31u &&
                cnt_reg < 31u && nd.rn == cnt_reg) {
              is_cmn = (nd.kind == DEC_ADD_IMM);
              cmp_lim = static_cast<int32_t>(nd.imm_s);
              has_cmp = true;
              end_reg = 31u;
              continue;
            }
            if (nd.kind == DEC_B_COND && nd.target_addr <= pc) {
              const uint8_t cc = static_cast<uint8_t>(nw & 0xFu);
              back_edge_target = nd.target_addr;
              if (end_reg < 31u && has_cmp && (cc == 1u || cc == 3u || cc == 11u) &&
                  (s.off_inexact & (1u << end_reg)) == 0u) {
                const int32_t eoff = s.off[end_reg];
                if (eoff != kNotStack && eoff != kUnknownStack && eoff <= 0 && eoff >= base) {
                  const int64_t diff = static_cast<int64_t>(eoff) - static_cast<int64_t>(base);
                  const int64_t step = static_cast<int64_t>(d.imm_s);
                  if (cc == 1u) {
                    if (eoff > base && (diff % step) == 0) {
                      bounded_post = true;
                      bounded_post_hi = eoff;
                    }
                  } else {
                    const int64_t rem = diff % step;
                    const int64_t hi = (eoff == base)
                        ? (static_cast<int64_t>(base) + step)
                        : (rem == 0 ? static_cast<int64_t>(eoff)
                                    : (static_cast<int64_t>(eoff) + (step - rem)));
                    if (hi <= 0) {
                      bounded_post = true;
                      bounded_post_hi = static_cast<int32_t>(hi);
                    }
                  }
                }
              } else if (cnt_reg < 31u && cnt_step > 0u && (is_subs_cnt || has_cmp) && cc == 1u) {
                // Verify straight-line preheader constant init of cnt_reg just before back_edge_target.
                bool cnt_init_ok = false;
                int64_t cnt_init = 0;
                for (uint32_t pk = 1u; pk <= 16u; ++pk) {
                  if (back_edge_target < 4u * pk) break;
                  const uint64_t ppc = back_edge_target - 4u * pk;
                  uint32_t pw = 0u;
                  DecInsn pd{};
                  if (!fetch(c, ppc, &pw) || !decode_arm64_for_lifting(pw, ppc, ppc, 1u, &pd)) break;
                  if (pd.kind == DEC_MOVZ && pd.rd == cnt_reg && pd.aux == 0u) {
                    cnt_init = static_cast<int64_t>(pd.imm_u);
                    cnt_init_ok = bw.single_entry_preheader(ppc, back_edge_target);
                    break;
                  }
                  if (is_cond_branch(pd.kind) || pd.kind == DEC_B || pd.kind == DEC_B_TAIL ||
                      pd.kind == DEC_BL || pd.kind == DEC_BLR || pd.kind == DEC_SVC ||
                      is_return(pd) || is_indirect_jump(pd)) break;
                  if ((arm64_reg_effects(pw, pd).may_write & gp(cnt_reg)) != 0u) break;
                }
                if (cnt_init_ok) {
                  const int64_t stop_val = has_cmp
                      ? (is_cmn ? -static_cast<int64_t>(cmp_lim) : static_cast<int64_t>(cmp_lim))
                      : 0;
                  const int64_t span = cnt_init - stop_val;
                  if (span > 0 && (span % static_cast<int64_t>(cnt_step)) == 0) {
                    const int64_t iters = span / static_cast<int64_t>(cnt_step);
                    if (iters > 0 && iters <= 4096) {
                      const int64_t hi = static_cast<int64_t>(base) + iters * static_cast<int64_t>(d.imm_s);
                      if (hi > kUnknownStack && hi <= 0) {
                        bounded_post = true;
                        bounded_post_hi = static_cast<int32_t>(hi);
                      }
                    }
                  }
                }
              }
              break;
            }
            if (is_cond_branch(nd.kind)) { bad = true; break; }
            if ((nd.flags & DEC_FLAG_SETS_FLAGS) != 0u) { has_cmp = false; is_subs_cnt = false; }
            const uint64_t mw = arm64_reg_effects(nw, nd).may_write;
            if ((mw & gp(rn)) != 0u) { bad = true; break; }
            if (end_reg < 31u && (mw & gp(end_reg)) != 0u) { bad = true; break; }
            if (cnt_reg < 31u && (mw & gp(cnt_reg)) != 0u) { bad = true; break; }
          }
          // Verify straight-line loop body [back_edge_target, pc) does not modify rn/end_reg/cnt_reg.
          if (bounded_post && !bad && back_edge_target != 0u && pc - back_edge_target <= 128u) {
            for (uint64_t a = back_edge_target; a < pc; a += 4u) {
              uint32_t lw = 0u;
              DecInsn ld{};
              if (!fetch(c, a, &lw) || !decode_arm64_for_lifting(lw, a, a, 1u, &ld)) {
                bounded_post = false; break;
              }
              if (ld.kind == DEC_BL || ld.kind == DEC_BLR || ld.kind == DEC_SVC ||
                  is_return(ld) || is_indirect_jump(ld) ||
                  ld.kind == DEC_B || ld.kind == DEC_B_TAIL || is_cond_branch(ld.kind)) {
                bounded_post = false; break;
              }
              const uint64_t mw = arm64_reg_effects(lw, ld).may_write;
              if ((mw & gp(rn)) != 0u ||
                  (end_reg < 31u && (mw & gp(end_reg)) != 0u) ||
                  (cnt_reg < 31u && (mw & gp(cnt_reg)) != 0u)) {
                bounded_post = false; break;
              }
            }
            if (bounded_post) {
              v = bounded_post_hi;
              v_inex = true;
            }
          }
        }
        if (rn == 31u) s.sp = v;
        else set_reg(rn, v, false, v_inex);
      }
      break;
    }
    default: {
      // No other instruction is modelled as moving a frame address.
      const uint64_t addressed = e.reads & kAllGp;
      bool derived = false;
      for (uint32_t r = 0u; r < 31u; ++r)
        if (((addressed >> r) & 1ULL) != 0ULL && s.off[r] != kNotStack) derived = true;
      const bool harmless = is_cond_branch(d.kind) || d.kind == DEC_NOP || d.kind == DEC_BARRIER ||
                            d.kind == DEC_CCMP_REG || d.kind == DEC_CCMP_IMM || d.kind == DEC_PAC ||
                            is_return(d) || d.kind == DEC_ADR || d.kind == DEC_ADRP ||
                            d.kind == DEC_MOVZ || d.kind == DEC_MOVN || d.kind == DEC_TRAP;
      const bool simd_struct = (w & 0xBE000000u) == 0x0C000000u;
      const bool atomic = (w & 0x3F000000u) == 0x08000000u || (w & 0x3B200C00u) == 0x38200000u;
      if (simd_struct) {
        // LD1..LD4/ST1..ST4 access at most 64 bytes from the base.
        bw.touch(base_of(rn), 0, 64u);
        const bool rn_inex = rn != 31u && ((s.off_inexact & (1u << rn)) != 0u);
        if (((w >> 22u) & 1u) == 0u) {
          if (rn_inex) bw.stored_inexact(s, base_of(rn), 64u);
          else bw.stored(s, base_of(rn), 64u, BodyWalk::kManyOwners);
        }
        if (((w >> 23u) & 1u) != 0u && base_of(rn) != kNotStack) {
          if (rn == 31u) s.sp = kUnknownStack;
          else set_reg(rn, kUnknownStack, false);
        }
        break;
      }
      if (atomic) {
        bw.touch(base_of(rn), 0, 16u);
        const bool rn_inex = rn != 31u && ((s.off_inexact & (1u << rn)) != 0u);
        if (rn_inex) bw.stored_inexact(s, base_of(rn), 16u);
        else bw.stored(s, base_of(rn), 16u, BodyWalk::kManyOwners);
        // STLR, STXP, SWP and CAS store Rt, Rt2 or Rs. Loads count as well.
        store_data(rd);
        store_data(rm);
        store_data((w >> 10u) & 31u);
      } else if (derived && !harmless) {
        bw.stack_unbounded();
      }
      // A definite destination is not a frame address any more. A possible
      // one may still be. `movi v29.16b,#1` leaves X29 alone.
      for (uint32_t r = 0u; r < 31u; ++r) {
        if ((e.writes >> r) & 1ULL) {
          s.off[r] = kNotStack;
          s.off_inexact &= ~(1u << r);
        } else if (((e.may_write >> r) & 1ULL) && s.off[r] != kNotStack) {
          s.off[r] = kUnknownStack;
          s.off_inexact |= (1u << r);
        }
      }
      break;
    }
  }
  s.written |= e.writes;
}

// REG-CALLEE-FORWARDED-GP (test_forwarded_gp_inputs): ADD X0,X0,X1
// observes the incoming X1. MOV X1,#1 before that ADD makes it a local.
// Only count forms with exact GP source fields. The general read set can
// include spurious operands (e.g. atomic encodings), and an unknown call
// can both read and replace every argument. Stop at the first such form.
bool exact_gp_operands(const DecInsn& d) {
  switch (d.kind) {
    case DEC_ADD_IMM: case DEC_SUB_IMM: case DEC_ADD_REG: case DEC_SUB_REG:
    case DEC_ADD_EXT: case DEC_SUB_EXT: case DEC_SP_ADD_IMM: case DEC_FP_FROM_SP:
    case DEC_LOGIC_IMM: case DEC_LOGIC_REG: case DEC_UBFM: case DEC_SBFM:
    case DEC_MADD: case DEC_MSUB: case DEC_SHIFTV: case DEC_EXTR:
    case DEC_UDIV: case DEC_SDIV: case DEC_SMULH: case DEC_UMULH:
    case DEC_ADR: case DEC_ADRP: case DEC_MOVZ: case DEC_MOVN: case DEC_MOVK:
    case DEC_CBZ: case DEC_CBNZ: case DEC_TBZ: case DEC_TBNZ:
      return true;
    case DEC_MEM_LOAD: case DEC_MEM_STORE: case DEC_LDP: case DEC_STP:
      return (d.addr_mode != ADDR_PRE_INDEX && d.addr_mode != ADDR_POST_INDEX) || d.rn == 31u;
    default: return false;
  }
}

// REG-ARM64-ACCESSOR (test_accessor_contract): a tagged field getter
// may return X0 + offset at its first RET and load [X0] at its second.
// A read mask alone cannot distinguish that from a call preserving X0.
// Prove the machine interface, never the original source type. Mapped code
// also requires an independent whole-body bound (RET reads LR)
// excluding other inputs and the incoming stack.
bool is_word_accessor(const Ctx& c, uint64_t entry) {
  constexpr unsigned limit = 32;
  constexpr uint64_t flags = 1ull << 63;
  constexpr uint64_t scratch = 0x3ff00u;  // X8..X17
  if ((entry & 3u) || entry > UINT64_MAX - 4u * limit) return false;
  uint64_t defined[limit]{};
  uint32_t reached = 1u;
  bool load = false, exit = false;
  // Only forward edges. At a join, definitions must hold on every path.
  auto merge = [&](unsigned dst, uint64_t defs) {
    const auto bit = 1u << dst;
    defined[dst] = (reached & bit) ? defined[dst] & defs : defs;
    reached |= bit;
  };
  for (unsigned i = 0; i < limit; ++i) {
    if (!(reached & (1u << i))) continue;
    const uint64_t pc = entry + 4u * i;
    uint32_t w = 0;
    if (!fetch(c, pc, &w)) return false;
    // Overlapping snapshots must agree, including after the first RET.
    for (uint32_t j = 0; j < c.region_count; ++j) {
      const auto& r = c.regions[j];
      if (pc < r.va || (r.va & 3u)) continue;
      const auto index = (pc - r.va) / 4u;
      if (index < r.count && r.words[index] != w) return false;
    }
    if (w == 0xd65f03c0u) {
      if (!(defined[i] & 1u)) return false;
      exit = true;
      continue;
    }
    DecInsn d{};
    if (!decode_arm64_for_lifting(w, pc, pc, 1u, &d) ||
        (d.flags & (DEC_FLAG_FP_SIMD | DEC_FLAG_USES_SP))) return false;
    switch (d.kind) {
      case DEC_MEM_LOAD:
        if (d.rn == 31u || d.addr_mode != ADDR_UNSIGNED_OFFSET) return false;
        load = true;
        break;
      case DEC_ADD_IMM: case DEC_SUB_IMM:
        if (d.rn == 31u || (d.rd == 31u && !(d.flags & DEC_FLAG_SETS_FLAGS))) return false;
        break;
      case DEC_LOGIC_REG: case DEC_MOVZ: case DEC_MOVN:
      case DEC_CBZ: case DEC_CBNZ: case DEC_TBZ: case DEC_TBNZ:
        break;
      case DEC_COND_SEL: case DEC_CCMP_IMM: case DEC_CCMP_REG: case DEC_B_COND:
        if (!(defined[i] & flags)) return false;
        break;
      default: return false;
    }
    const auto e = arm64_reg_effects(w, d);
    if (!i && e.reads != gp(0u)) return false;
    if ((e.reads & ~(1ull | (defined[i] & scratch))) || (e.may_write & ~(scratch | 1ull))) return false;
    const auto next = defined[i] | e.writes | ((d.flags & DEC_FLAG_SETS_FLAGS) ? flags : 0u);
    if (is_cond_branch(d.kind)) {
      if (d.target_addr <= pc || d.target_addr - entry >= limit * 4u) return false;
      merge((d.target_addr - entry) / 4u, next);
    }
    if (i + 1u == limit) return false;
    merge(i + 1u, next);
  }
  return load && exit;
}

// REG-DISPLAY-CALLEE-X0 (test_overwritten_x0): an accessor with
// CMN X8,#1; B.EQ ready; MOV X0,#1; BL init; ready: LDR X0,[X8]
// replaces X0 on both paths. The BL target and the eventual tail jump
// may be unmapped. Prove this local fact independently of the complete
// read set, without making any claim about stack arguments or callees.
bool replaces_x0_before_call(const Ctx& c, uint64_t entry, bool& overwrites_void_x0) {
  // Forward-only paths through one bounded display prefix. A bit means
  // an incoming register may still reach this PC. Union at joins keeps
  // the unwritten path, even when the other arm did write X0.
  constexpr uint32_t limit = 64u;
  constexpr uint64_t flags = 1ULL << 31u;
  uint64_t reached = 1u;
  uint64_t incoming[limit]{};
  incoming[0] = kAll | flags;
  bool call = false, exit = false, mapped = false, all_inline_replaced = true;
  for (uint32_t i = 0u; i < limit; ++i) {
    if (!((reached >> i) & 1u)) continue;
    const uint64_t pc = entry + i * 4ULL;
    uint32_t w = 0u;
    DecInsn d{};
    if (pc < entry || !fetch(c, pc, &w) || !decode_arm64_for_lifting(w, pc, pc, 1u, &d)) return false;
    if (d.kind == DEC_BL || d.kind == DEC_B || d.kind == DEC_B_TAIL || d.kind == DEC_RET) {
      // The initial X0 must already be dead at every possible escape.
      // Do not count a pass-through RET as evidence for a nullary call.
      if ((incoming[i] & 1u) || (d.kind == DEC_RET && w != 0xd65f03c0u)) return false;
      // REG-DISPLAY-CALLEE-X0 (test_overwritten_x0): a mapped BL
      // to MOV X0,X1; RET observes the incoming X1. Leave such calls
      // and local jumps to the full analysis, including their positions.
      uint32_t destination = 0u;
      if (d.kind != DEC_RET && fetch(c, d.target_addr, &destination)) {
        if (d.kind != DEC_BL) return false;
        mapped = true;
      }
      if (incoming[i] & 7u) all_inline_replaced = false;
      if (d.kind == DEC_BL) call = true;
      else exit = true;
      continue;
    }
    if (!exact_gp_operands(d) && d.kind != DEC_B_COND &&
        !(d.kind == DEC_ATOMIC_LDXR && d.subop == ATOMIC_LDAR)) return false;
    const auto e = arm64_reg_effects(w, d);
    // STP X29,X30,[SP,#-16]! is a frame save. MOV X0,X20 or
    // B.EQ with no flag producer, however, needs outside state.
    const bool save = d.kind == DEC_STP && d.rn == 31u && (w >> 26u) == 0x2au;
    const uint64_t reads = save ? e.reads & ~(kCalleeSaved | gp(30u)) : e.reads;
    if ((reads & incoming[i]) || (d.kind == DEC_B_COND && (incoming[i] & flags))) return false;
    const auto next = incoming[i] & ~(e.writes | ((d.flags & DEC_FLAG_SETS_FLAGS) ? flags : 0u));
    if (is_cond_branch(d.kind)) {
      if (d.target_addr <= pc || d.target_addr - entry >= limit * 4u) return false;
      const auto branch = (d.target_addr - entry) / 4u;
      incoming[branch] |= next;
      reached |= 1ULL << branch;
    }
    if (i + 1u == limit) return false;
    incoming[i + 1u] |= next;
    reached |= 1ULL << (i + 1u);
  }
  // Only a guarded call with an independent fast exit. An unguarded
  // wrapper could simply supply X0 and forward all its other inputs.
  // REG-CALLEE-VOID-X0 (test_overwritten_x0): MOV W0,#2; MOV W1,#13;
  // MOV W2,#0; BL init kills the entire inline X0..X2 guess before
  // even a mapped child can consume it. Never infer the wrapper's arity.
  overwrites_void_x0 = call && all_inline_replaced;
  // PR #10250, review 5089299698 (test_overwritten_x0): an
  // unmapped initializer may still observe the original X1 or X2.
  // Both SSA passes drop the entire inline triple on this proof.
  return call && exit && !mapped && all_inline_replaced;
}

// Pure V-register-only architectural fallback for AdvSIMD/Crypto encodings
// not yet lifted by decode_arm64_for_lifting (zero GP/SP/flag/branch effects).
bool decode_vreg_only_fallback(uint32_t w, Arm64RegEffects* out) {
  const uint32_t rd = w & 31u;
  const uint32_t rn = (w >> 5u) & 31u;
  const uint32_t rm = (w >> 16u) & 31u;
  // AdvSIMD scalar pairwise (FADDP, ADDP, FMAXP, FMINP, FMAXNMP, FMINNMP).
  if ((w & 0xdf3e0c00u) == 0x5e300800u) {
    out->reads = vec(rn);
    out->writes = out->may_write = vec(rd);
    return true;
  }
  // AdvSIMD three different (UMLSL, UMLAL, SMLSL, SMLAL, UMULL, SMULL, SUBHN2, etc.).
  if ((w & 0x9f200c00u) == 0x0e200000u) {
    const uint32_t opc = (w >> 12u) & 0xfu;
    const bool high_half = ((w >> 30u) & 1u) != 0u;
    const bool accum = (opc == 4u || opc == 5u || opc == 8u || opc == 9u ||
                        opc == 10u || opc == 11u || (opc == 6u && high_half));
    out->reads = vec(rn) | vec(rm) | (accum ? vec(rd) : 0ULL);
    out->writes = out->may_write = vec(rd);
    return true;
  }
  // Crypto 2-register SHA (SHA1H=0, SHA1SU1=1, SHA256SU0=2).
  if ((w & 0xffff0c00u) == 0x5e280800u) {
    const uint32_t opc = (w >> 12u) & 0xfu;
    if (opc <= 2u) {
      const bool reads_rd = (opc == 1u || opc == 2u);
      out->reads = vec(rn) | (reads_rd ? vec(rd) : 0ULL);
      out->writes = out->may_write = vec(rd);
      return true;
    }
  }
  // Crypto 2-register AES (AESE=4, AESD=5, AESMC=6, AESIMC=7).
  if ((w & 0xffff0c00u) == 0x4e280800u) {
    const uint32_t opc = (w >> 12u) & 0xfu;
    if (opc >= 4u && opc <= 7u) {
      const bool reads_rd = (opc == 4u || opc == 5u);
      out->reads = vec(rn) | (reads_rd ? vec(rd) : 0ULL);
      out->writes = out->may_write = vec(rd);
      return true;
    }
  }
  // Crypto 3-register SHA-1 (SHA1C/P/M: op=0..2, SHA1SU0: op=3) and SHA-256 (SHA256H/H2/SU1: op=4..6).
  if ((w & 0xffe08c00u) == 0x5e000000u) {
    const uint32_t opc = (w >> 12u) & 7u;
    if (opc <= 6u) {
      out->reads = vec(rd) | vec(rn) | vec(rm);
      out->writes = out->may_write = vec(rd);
      return true;
    }
  }
  // Crypto SHA512 2-register (SHA512SU0).
  if ((w & 0xfffffc00u) == 0xcec08000u) {
    out->reads = vec(rn) | vec(rd);
    out->writes = out->may_write = vec(rd);
    return true;
  }
  // Crypto SHA512 3-register (SHA512H: op=0, SHA512SU1: op=1, SHA512H2: op=2, RAX1: op=3).
  if ((w & 0xffe0f000u) == 0xce608000u) {
    const uint32_t opc = (w >> 10u) & 3u;
    out->reads = vec(rn) | vec(rm) | (opc < 3u ? vec(rd) : 0ULL);
    out->writes = out->may_write = vec(rd);
    return true;
  }
  return false;
}

static bool add_edge_unique(Ctx& c, uint32_t callee, uint32_t caller) {
  for (uint32_t i = 0u; i < c.edge_count; ++i) {
    if (c.edges[i].callee == callee && c.edges[i].caller == caller) return true;
  }
  if (c.edge_count == kMaxEdges) return false;
  c.edges[c.edge_count++] = Edge{callee, caller};
  return true;
}

// Closed Swift 5+ Value Witness Table destroy thunk:
//   (value: x0) -> value (x0); calls VWT[0x08](x0, static_metadata) -> void.
static bool is_closed_swift_vwt_destroy_thunk(const Ctx& c, uint64_t entry) {
  uint32_t w[13]{};
  for (uint32_t i = 0u; i < 13u; ++i) {
    if (!fetch(c, entry + 4u * i, &w[i])) return false;
  }
  if (w[0] != 0xa9be4ff4u || w[1] != 0xa9017bfdu || w[2] != 0x910043fdu ||
      w[3] != 0xaa0003f3u) return false;
  if ((w[4] & 0x9f00001fu) != 0x90000001u) return false; // adrp x1, ...
  if ((w[5] & 0xffc003ffu) != 0x91000021u) return false; // add  x1, x1, #imm
  return w[6] == 0xf85f8028u &&  // ldur x8, [x1, #-8]
         w[7] == 0xf9400508u &&  // ldr  x8, [x8, #8]  (destroy)
         w[8] == 0xd63f0100u &&  // blr  x8
         w[9] == 0xaa1303e0u &&  // mov  x0, x19
         w[10] == 0xa9417bfdu && // ldp  x29, x30, [sp, #16]
         w[11] == 0xa8c24ff4u && // ldp  x20, x19, [sp], #32
         w[12] == 0xd65f03c0u;   // ret
}


bool read_table_bytes(const Ctx& c, uint64_t va, uint8_t* dst, uint32_t len) {
  if (!len) return false;
  for (uint32_t i = 0u; i < c.rodata_count; ++i) {
    const auto& ro = c.rodata[i];
    if (!ro.bytes || !ro.size || va < ro.va) continue;
    const uint64_t off = va - ro.va;
    if (off <= ro.size && len <= ro.size - off) {
      for (uint32_t k = 0u; k < len; ++k) dst[k] = ro.bytes[off + k];
      return true;
    }
  }
  for (uint32_t k = 0u; k < len; ++k) {
    const uint64_t bva = va + k;
    uint32_t w = 0u;
    if (!fetch(c, bva & ~3ULL, &w)) return false;
    dst[k] = static_cast<uint8_t>((w >> ((bva & 3ULL) * 8u)) & 0xFFu);
  }
  return true;
}

bool resolve_adrp_add_base(const Ctx& c, uint64_t start_pc, uint64_t end_pc, uint32_t reg, uint64_t* out_va) {
  if (reg >= 31u || end_pc <= start_pc) return false;
  // Scan backwards from end_pc - 4 down to start_pc for ADD reg, reg, #imm12 preceded by ADRP reg, #page.
  bool found_add = false;
  uint32_t add_imm = 0u;
  uint64_t scan_pc = end_pc;
  uint32_t steps = 0u;
  while (scan_pc > start_pc && steps < 512u) {
    scan_pc -= 4u;
    ++steps;
    uint32_t w = 0u;
    if (!fetch(c, scan_pc, &w)) break;
    // ADD Xd, Xn, #imm12 (sh=0 or sh=1)
    if (!found_add && (w & 0xFF800000u) == 0x91000000u && (w & 31u) == reg && ((w >> 5u) & 31u) == reg) {
      const uint32_t imm12 = (w >> 10u) & 0xFFFu;
      const uint32_t sh = (w >> 22u) & 1u;
      add_imm = sh ? (imm12 << 12u) : imm12;
      found_add = true;
      continue;
    }
    // ADRP Xd, #page
    if ((w & 0x9F000000u) == 0x90000000u && (w & 31u) == reg) {
      const uint32_t immlo = (w >> 29u) & 3u;
      const uint32_t immhi = (w >> 5u) & 0x7FFFFu;
      const int32_t imm21 = static_cast<int32_t>(((immhi << 2u) | immlo) << 11u) >> 11;
      const uint64_t page = (scan_pc & ~0xFFFULL) + (static_cast<uint64_t>(static_cast<int64_t>(imm21)) << 12u);
      *out_va = page + (found_add ? add_imm : 0u);
      return true;
    }
    DecInsn dd{};
    if (decode_arm64_for_lifting(w, scan_pc, scan_pc, 1u, &dd)) {
      if (reg >= 19u && reg <= 28u && steps > 16u) {
        if (is_return(dd)) continue;
        // Skip mid-function epilogue restores of callee-saved registers from SP/FP
        // only when followed within 8 instructions by a straight-line epilogue RET / tail B.
        if ((dd.kind == DEC_LDP || dd.kind == DEC_MEM_LOAD) && (dd.rn == 31u || dd.rn == 29u)) {
          bool in_epilogue = false;
          for (uint32_t ek = 1u; ek <= 8u; ++ek) {
            uint32_t ew = 0u;
            if (!fetch(c, scan_pc + ek * 4u, &ew)) break;
            DecInsn ed{};
            if (!decode_arm64_for_lifting(ew, scan_pc + ek * 4u, scan_pc + ek * 4u, 1u, &ed)) break;
            if (is_return(ed) || ed.kind == DEC_B) {
              in_epilogue = true;
              break;
            }
            const bool is_sp_restore =
                ((ed.kind == DEC_LDP || ed.kind == DEC_MEM_LOAD) && (ed.rn == 31u || ed.rn == 29u)) ||
                ((ew & 0xFF8003FFu) == 0x910003FFu) || // ADD SP, SP, #imm
                (ew == 0xD50323BFu) || (ew == 0xD50323FFu); // AUTIASP / AUTIBSP
            if (!is_sp_restore) break;
          }
          if (in_epilogue) continue;
        }
      }
      const auto eff = arm64_reg_effects(w, dd);
      if ((eff.may_write & gp(reg)) != 0u) return false;
      if (steps > 16u && !(reg >= 19u && reg <= 28u) && (is_return(dd) || is_indirect_jump(dd))) break;
    } else {
      return false;
    }
  }
  return false;
}

uint32_t resolve_callee_jump_table(Ctx& c, uint64_t entry, uint64_t br_pc, uint32_t br_reg,
                                   uint64_t* out_targets, uint32_t max_targets) {
  if (br_reg >= 31u || br_pc < entry + 12u || !out_targets || !max_targets) return 0u;
  // 1. Find `add br_reg, anchor_reg, off_reg [, lsl #add_shift]` within 4 insns before `br`.
  uint32_t w_add = 0u;
  uint64_t add_pc = 0u;
  for (uint32_t ak = 1u; ak <= 4u; ++ak) {
    if (br_pc < entry + ak * 4u) break;
    const uint64_t cand_pc = br_pc - ak * 4u;
    uint32_t cw = 0u;
    if (!fetch(c, cand_pc, &cw)) break;
    if ((cw & 0xFFE00000u) == 0x8B000000u && (cw & 31u) == br_reg) {
      w_add = cw;
      add_pc = cand_pc;
      break;
    }
    DecInsn cd{};
    if (!decode_arm64_for_lifting(cw, cand_pc, cand_pc, 1u, &cd)) break;
    if ((arm64_reg_effects(cw, cd).may_write & gp(br_reg)) != 0u) break;
  }
  if (add_pc == 0u) return 0u;
  const uint32_t add_shift = (w_add >> 10u) & 63u;
  if (add_shift != 0u && add_shift != 2u) return 0u;
  uint32_t anchor_reg = (w_add >> 5u) & 31u;
  uint32_t off_reg = (w_add >> 16u) & 31u;
  if (anchor_reg >= 31u || off_reg >= 31u) return 0u;

  // 2. Scan backwards up to 16 insns from add_pc - 4 for:
  //    - LDRB/LDRH/LDRSW off_reg, [base_reg, idx_reg (, lsl #ldr_shift)]
  //    - ADR anchor_reg, #imm
  bool found_ldr = false;
  uint32_t elem_size = 0u;
  bool elem_signed = false;
  uint32_t base_reg = 31u, idx_reg = 31u;
  uint64_t ldr_pc = 0u;
  bool found_adr = false;
  uint64_t anchor_va = 0u;

  for (uint32_t k = 1u; k <= 16u; ++k) {
    if (add_pc < entry + k * 4u) break;
    const uint64_t pc = add_pc - k * 4u;
    uint32_t w = 0u;
    if (!fetch(c, pc, &w)) break;
    // Check ADR anchor_reg, #imm
    if (!found_adr && (w & 0x9F000000u) == 0x10000000u && (w & 31u) == anchor_reg) {
      const uint32_t immlo = (w >> 29u) & 3u;
      const uint32_t immhi = (w >> 5u) & 0x7FFFFu;
      const int32_t imm21 = static_cast<int32_t>(((immhi << 2u) | immlo) << 11u) >> 11;
      anchor_va = pc + static_cast<uint64_t>(static_cast<int64_t>(imm21));
      found_adr = true;
      if (found_ldr) break;
      continue;
    }
    // Check register-offset loads into off_reg:
    // LDRB Wt, [Xn, Xm]       : 0x38600800 (mask 0xFFE04C00 == 0x38604800 or 0x38606800)
    // LDRH Wt, [Xn, Xm, lsl#1]: 0x78607800 (mask 0xFFE04C00 == 0x78604800/0x78606800/0x78607800)
    // LDRSW Xt, [Xn, Xm, lsl#2]: 0xB8A07800 (mask 0xFFE0FC00 == 0xB8A07800)
    if (!found_ldr && (w & 31u) == off_reg) {
      const uint32_t op_hi = w & 0xFFE00C00u;
      const uint32_t opt = (w >> 13u) & 7u;
      const uint32_t s_bit = (w >> 12u) & 1u;
      if (op_hi == 0x38600800u && (opt == 3u || opt == 2u)) {  // LDRB
        elem_size = 1u; elem_signed = false;
        base_reg = (w >> 5u) & 31u; idx_reg = (w >> 16u) & 31u;
        ldr_pc = pc; found_ldr = true;
        if (found_adr) break;
        continue;
      } else if (op_hi == 0x78600800u && (opt == 3u || opt == 2u) && s_bit == 1u) {  // LDRH lsl #1
        elem_size = 2u; elem_signed = false;
        base_reg = (w >> 5u) & 31u; idx_reg = (w >> 16u) & 31u;
        ldr_pc = pc; found_ldr = true;
        if (found_adr) break;
        continue;
      } else if (op_hi == 0xB8A00800u && (opt == 3u || opt == 2u) && s_bit == 1u) {  // LDRSW lsl #2
        elem_size = 4u; elem_signed = true;
        base_reg = (w >> 5u) & 31u; idx_reg = (w >> 16u) & 31u;
        ldr_pc = pc; found_ldr = true;
        if (found_adr) break;
        continue;
      }
      return 0u;
    }
    DecInsn dd{};
    if (!decode_arm64_for_lifting(w, pc, pc, 1u, &dd)) break;
    if (is_return(dd) || is_indirect_jump(dd) || dd.kind == DEC_B || dd.kind == DEC_B_TAIL ||
        dd.kind == DEC_BL || is_indirect_call(dd)) break;
    if (is_cond_branch(dd.kind)) break;
  }
  if (!found_ldr || !found_adr || base_reg >= 31u || idx_reg >= 31u) return 0u;

  // 3. Resolve table_va from ADRP+ADD on base_reg (local or loop-invariant from entry).
  uint64_t table_va = 0u;
  if (!resolve_adrp_add_base(c, entry, ldr_pc, base_reg, &table_va)) return 0u;

  // 4. Prove upper bound on idx_reg (1 <= count <= 128).
  uint32_t cur_idx = idx_reg;
  uint32_t count = 0u;
  bool saw_b_hi = false, saw_b_hs = false;
  for (uint32_t k = 1u; k <= 16u; ++k) {
    if (ldr_pc < entry + k * 4u) break;
    const uint64_t pc = ldr_pc - k * 4u;
    uint32_t w = 0u;
    if (!fetch(c, pc, &w)) break;
    // B.HI (cond=8) or B.HS (cond=2)
    if ((w & 0xFF000010u) == 0x54000000u) {
      const uint32_t cond = w & 15u;
      if (cond == 8u) { saw_b_hi = true; continue; }
      if (cond == 2u) { saw_b_hs = true; continue; }
      break;
    }
    // CMP Wn/Xn, #imm12  (SUBS WZR/XZR, Rn, #imm12, sh=0)
    if ((saw_b_hi || saw_b_hs) && (w & 0x7FC0001Fu) == 0x7100001Fu && ((w >> 5u) & 31u) == cur_idx) {
      const uint32_t imm12 = (w >> 10u) & 0xFFFu;
      count = saw_b_hi ? (imm12 + 1u) : imm12;
      break;
    }
    // Follow simple MOV Wd, Wm / MOV Xd, Xm on cur_idx
    if ((w & 0x7FE0FFE0u) == 0x2A0003E0u && (w & 31u) == cur_idx) {
      const uint32_t rm = (w >> 16u) & 31u;
      if (rm < 31u) { cur_idx = rm; continue; }
      break;
    }
    // UBFM 64-bit: LSR Xd, Xn, #sh (imms==63) or UBFX Xd, Xn, #lsb, #width (imms>=immr)
    if ((w & 0xFFC00000u) == 0xD3400000u && (w & 31u) == cur_idx) {
      const uint32_t immr = (w >> 16u) & 63u;
      const uint32_t imms = (w >> 10u) & 63u;
      if (imms == 63u && immr >= 57u) {
        count = 1u << (64u - immr);
        break;
      } else if (imms >= immr && (imms - immr + 1u) <= 7u) {
        count = 1u << (imms - immr + 1u);
        break;
      }
      break;
    }
    // UBFM 32-bit: LSR Wd, Wn, #sh (imms==31) or UBFX Wd, Wn, #lsb, #width
    if ((w & 0xFFC00000u) == 0x53000000u && (w & 31u) == cur_idx) {
      const uint32_t immr = (w >> 16u) & 31u;
      const uint32_t imms = (w >> 10u) & 31u;
      if (imms == 31u && immr >= 25u) {
        count = 1u << (32u - immr);
        break;
      } else if (imms >= immr && (imms - immr + 1u) <= 7u) {
        count = 1u << (imms - immr + 1u);
        break;
      }
      break;
    }
    // ORR Wd, Wd, Wm where Wm comes from `mov Wm, #(1<<w); csel Wm, Wm, wzr, cond` and Wd from `ubfx(..., #w)`
    if ((w & 0x7FE0FC00u) == 0x2A000000u && (w & 31u) == cur_idx && ((w >> 5u) & 31u) == cur_idx) {
      const uint32_t mask_reg = (w >> 16u) & 31u;
      if (mask_reg < 31u && pc >= entry + 16u) {
        uint32_t w_csel = 0u, w_mov = 0u;
        bool ok_mask = false;
        uint32_t mask_bit = 0u;
        if (fetch(c, pc - 4u, &w_csel) && fetch(c, pc - 8u, &w_mov) &&
            (w_csel & 0x7FE00C00u) == 0x1A800000u && (w_csel & 31u) == mask_reg &&
            ((w_csel >> 5u) & 31u) == mask_reg && ((w_csel >> 16u) & 31u) == 31u &&
            (w_mov & 0x7FE00000u) == 0x52800000u && (w_mov & 31u) == mask_reg) {
          mask_bit = (w_mov >> 5u) & 0xFFFFu;
          ok_mask = (mask_bit != 0u && mask_bit <= 64u && (mask_bit & (mask_bit - 1u)) == 0u);
        }
        if (ok_mask) {
          // Find UBFX into cur_idx within the next 6 insns back
          for (uint32_t j = 3u; j <= 8u && pc >= entry + j * 4u; ++j) {
            uint32_t wu = 0u;
            if (!fetch(c, pc - j * 4u, &wu)) break;
            if ((wu & 0xFFC00000u) == 0xD3400000u && (wu & 31u) == cur_idx) {
              const uint32_t immr = (wu >> 16u) & 63u;
              const uint32_t imms = (wu >> 10u) & 63u;
              if (imms >= immr && (imms - immr + 1u) <= 6u && (1u << (imms - immr + 1u)) == mask_bit) {
                count = mask_bit * 2u;
              }
              break;
            }
          }
          if (count) break;
        }
      }
      break;
    }
    // Stop if cur_idx is overwritten by an unrecognized instruction
    DecInsn dd{};
    if (!decode_arm64_for_lifting(w, pc, pc, 1u, &dd)) break;
    if (is_return(dd) || is_indirect_jump(dd) || dd.kind == DEC_B || dd.kind == DEC_B_TAIL ||
        dd.kind == DEC_BL || is_indirect_call(dd)) break;
    if ((arm64_reg_effects(w, dd).may_write & gp(cur_idx)) != 0u) break;
  }
  if (count == 0u && ldr_pc > entry && ((ldr_pc - entry) / 4u) <= 128u) {
    bool in_entry_prefix = true;
    bool clobbered = false;
    uint32_t entry_bound = 0u;
    for (uint64_t fpc = entry; fpc < ldr_pc; fpc += 4u) {
      uint32_t fw = 0u;
      if (!fetch(c, fpc, &fw)) { clobbered = true; break; }
      if ((fw & 0x7FE0FFE0u) == 0x2A0003E0u && (fw & 31u) == cur_idx && ((fw >> 16u) & 31u) == cur_idx) {
        continue;
      }
      uint32_t b = 0u;
      if ((fw & 0xFFC00000u) == 0xD3400000u && (fw & 31u) == cur_idx) {
        const uint32_t immr = (fw >> 16u) & 63u, imms = (fw >> 10u) & 63u;
        if (imms == 63u && immr >= 57u) b = 1u << (64u - immr);
        else if (imms >= immr && (imms - immr + 1u) <= 7u) b = 1u << (imms - immr + 1u);
      } else if ((fw & 0xFFC00000u) == 0x53000000u && (fw & 31u) == cur_idx) {
        const uint32_t immr = (fw >> 16u) & 31u, imms = (fw >> 10u) & 31u;
        if (imms == 31u && immr >= 25u) b = 1u << (32u - immr);
        else if (imms >= immr && (imms - immr + 1u) <= 7u) b = 1u << (imms - immr + 1u);
      }
      if (b > 0u && b <= 128u) {
        if (in_entry_prefix && entry_bound == 0u) { entry_bound = b; continue; }
        clobbered = true; break;
      }
      DecInsn fd{};
      if (!decode_arm64_for_lifting(fw, fpc, fpc, 1u, &fd)) { clobbered = true; break; }
      if ((arm64_reg_effects(fw, fd).may_write & gp(cur_idx)) != 0u) { clobbered = true; break; }
      if (cur_idx < 19u && (fd.kind == DEC_BL || is_indirect_call(fd))) { clobbered = true; break; }
      if (is_cond_branch(fd.kind) || fd.kind == DEC_B || fd.kind == DEC_B_TAIL ||
          is_return(fd) || is_indirect_jump(fd)) {
        in_entry_prefix = false;
      }
    }
    if (!clobbered && entry_bound > 0u) count = entry_bound;
  }
  // 5. Read table bytes and compute validated, deduplicated branch targets.
  uint8_t buf[512]{};
  if (count == 0u || count > sizeof(buf) / elem_size) return 0u;
  if (!read_table_bytes(c, table_va, buf, count * elem_size)) return 0u;

  uint32_t out_n = 0u;
  for (uint32_t i = 0u; i < count; ++i) {
    int64_t delta = 0;
    if (elem_size == 1u) {
      delta = static_cast<int64_t>(buf[i]) << add_shift;
    } else if (elem_size == 2u) {
      const uint16_t v = static_cast<uint16_t>(buf[i * 2u]) | (static_cast<uint16_t>(buf[i * 2u + 1u]) << 8u);
      delta = static_cast<int64_t>(v) << add_shift;
    } else {
      const uint32_t u = static_cast<uint32_t>(buf[i * 4u]) |
                         (static_cast<uint32_t>(buf[i * 4u + 1u]) << 8u) |
                         (static_cast<uint32_t>(buf[i * 4u + 2u]) << 16u) |
                         (static_cast<uint32_t>(buf[i * 4u + 3u]) << 24u);
      const int32_t sv = static_cast<int32_t>(u); (void)elem_signed;
      delta = static_cast<int64_t>(sv) << add_shift;
    }
    const uint64_t target = anchor_va + static_cast<uint64_t>(delta);
    if ((target & 3u) != 0u) return 0u;
    const uint64_t dist = target >= entry ? (target - entry) : (entry - target);
    if (dist > 0x10000ULL) return 0u;
    uint32_t dummy = 0u;
    if (!fetch(c, target, &dummy)) { note_missing(c, target); return 0u; }
    bool dup = false;
    for (uint32_t j = 0u; j < out_n; ++j) {
      if (out_targets[j] == target) { dup = true; break; }
    }
    if (!dup) {
      if (out_n >= max_targets) return 0u;
      out_targets[out_n++] = target;
    }
  }
  return out_n;
}

bool analyze_body(Ctx& c, uint32_t self, Node* result) {
  const uint64_t entry = c.nodes[self].target;
  if (is_closed_swift_vwt_destroy_thunk(c, entry)) {
    result->reads = gp(30u) | gp(0u);
    result->entry_gp_inputs = 1u;
    result->written = gp(0u) | gp(1u) | gp(8u);
    result->clobbers = 0u;
    result->sp_exit = 0;
    result->stack_hi = 0;
    result->abi_stack = false;
    result->x0_ret = 1u;
    result->x1_ret = 8u;
    result->v0_ret = 8u;
    result->v0_ret_bits = 0u;
    result->vec_arg_widths = 0u;
    result->uses_incoming_flags = false;
    result->has_calls = true;
    result->x8_stored_to = false;
    result->x8_bad_use = false;
    result->verified_noreturn = false;
    return true;
  }
  hex::ArenaScope scope(*c.scratch);
  BodyWalk bw{c, nullptr, 0u, nullptr, nullptr};
  bw.leaders = c.scratch->alloc<Leader>(kMaxLeaders);
  bw.hash = hex::arena_alloc_zeroed<uint32_t>(*c.scratch, 2u * kMaxLeaders);
  bw.work = c.scratch->alloc<uint32_t>(kMaxLeaders + 1u);
  bw.jt_edges = c.scratch->alloc<BodyWalk::JtEdge>(BodyWalk::kMaxJtEdges);
  if (!bw.leaders || !bw.hash || !bw.work || !bw.jt_edges) return false;

  for (auto& o : bw.save_off) o = kNotStack;

  // Leaders first: each target of a branch, and the fall-through after one.
  bool complete = true;
  uint32_t insns = 0u;
  uint8_t unchanged_gp = 0xffu;
  bw.find(entry, true);
  for (uint32_t l = 0u; l < bw.leader_count; ++l) {
    for (uint64_t pc = bw.leaders[l].pc;; pc += 4u) {
      if (pc != bw.leaders[l].pc && bw.find(pc, false) != UINT32_MAX) break;
      uint32_t w = 0u;
      if (!fetch(c, pc, &w)) {
        note_missing(c, pc);
        complete = false;
        break;
      }
      DecInsn d{};
      Arm64RegEffects vreg_fb{};
      if (++insns > kMaxInsnsPerNode || ++c.steps > kMaxTotalSteps) return false;
      if (!decode_arm64_for_lifting(w, pc, pc, 1u, &d)) {
        if (decode_vreg_only_fallback(w, &vreg_fb)) continue;
        return false;
      }
      if (l == 0u && unchanged_gp) {
        if (!exact_gp_operands(d)) {
          unchanged_gp = 0u;
        } else {
          const auto effects = arm64_reg_effects(w, d);
          result->entry_gp_inputs |= static_cast<uint8_t>(effects.reads & unchanged_gp);
          unchanged_gp &= static_cast<uint8_t>(~effects.may_write);
        }
      }
      if (d.kind == DEC_BR) {
        uint64_t jt[64]{};
        const uint32_t jn = resolve_callee_jump_table(c, entry, pc, d.rn, jt, 64u);
        if (jn > 0u) {
          for (uint32_t ji = 0u; ji < jn; ++ji) {
            const uint32_t ti = bw.find(jt[ji], true);
            if (ti == UINT32_MAX) return false;
            if (bw.leaders[ti].branch_in_count < 0xFFFFu) ++bw.leaders[ti].branch_in_count;
          }
        } else if (c.missing != nullptr && c.rodata_count == 0u && d.rn < 31u && pc >= entry + 12u) {
          // Discovery-only mode (rodata not yet supplied): if this is a jump-table
          // dispatch (`add br_reg, anchor, off [, lsl #0|#2]`), scan following switch
          // case blocks within the same function so unmapped BL/tail targets are
          // requested before the full rodata-backed analysis runs.
          uint32_t w_add = 0u;
          if (fetch(c, pc - 4u, &w_add) && (w_add & 0xFFE00000u) == 0x8B000000u &&
              (w_add & 31u) == d.rn) {
            const uint32_t add_shift = (w_add >> 10u) & 63u;
            if (add_shift == 0u || add_shift == 2u) {
              for (uint32_t sk = 1u; sk <= 256u; ++sk) {
                const uint64_t spc = pc + static_cast<uint64_t>(sk) * 4u;
                uint32_t sw = 0u;
                if (!fetch(c, spc, &sw)) break;
                if (sw == 0xD503237Fu || sw == 0xD503245Fu ||
                    ((sw & 0xFFC07FFFu) == 0xA9807BFDu && (sw & 0x00200000u) != 0u)) {
                  break;
                }
                DecInsn sd{};
                if (!decode_arm64_for_lifting(sw, spc, spc, 1u, &sd)) continue;
                if (sd.kind == DEC_BL || sd.kind == DEC_B || sd.kind == DEC_B_TAIL) {
                  const uint64_t tgt = sd.target_addr;
                  if (tgt != 0u && !find_known(c, tgt)) {
                    uint32_t tw = 0u;
                    if (!fetch(c, tgt, &tw)) note_missing(c, tgt);
                  }
                }
              }
            }
          }
        }
        break;
      }
      if (is_return(d) || is_indirect_jump(d) || d.kind == DEC_TRAP) break;
      if (d.kind == DEC_BL) {
        bw.has_calls = true;
        if (const Arm64KnownCallee* k = find_known(c, d.target_addr)) {
          if (k->noreturn) break;
          continue;
        }
        const uint32_t n = node_for(c, d.target_addr);
        if (n == UINT32_MAX) return false;
        if (c.nodes[n].sp_exit == kNoExit) break;
        continue;
      }
      const bool jump = d.kind == DEC_B || d.kind == DEC_B_TAIL;
      if (!jump && !is_cond_branch(d.kind)) continue;
      if (jump && find_known(c, d.target_addr)) break;
      const uint32_t ti = bw.find(d.target_addr, true);
      if (ti == UINT32_MAX) return false;
      if (bw.leaders[ti].branch_in_count < 0xFFFFu) ++bw.leaders[ti].branch_in_count;
      if (!jump && bw.find(pc + 4u, true) == UINT32_MAX) return false;
      break;
    }
  }
  if (!complete) return false;

  State init{};
  init.written = 0u;
  init.sp = 0;
  init.x0_state = 1u;
  init.x1_state = 1u;
  init.v0_state = 1u;
  init.v0_bits = 0u;
  init.x8_regs = (1u << 8u);
  for (auto& o : init.off) o = kNotStack;
  bw.leaders[0].in = init;
  bw.leaders[0].reached = true;
  bw.push(0u);
  while (bw.work_head != bw.work_tail && !bw.failed) {
    const uint32_t l = bw.work[bw.work_head];
    bw.work_head = (bw.work_head + 1u) % (kMaxLeaders + 1u);
    bw.leaders[l].queued = false;
    State s = bw.leaders[l].in;
    bw.current = l;
    const uint64_t reads_before = bw.reads;
    bw.reads = 0u;
    for (uint64_t pc = bw.leaders[l].pc;; pc += 4u) {
      if (pc != bw.leaders[l].pc && bw.find(pc, false) != UINT32_MAX) {
        bw.flow(pc, s);
        break;
      }
      uint32_t w = 0u;
      DecInsn d{};
      if (++c.steps > kMaxTotalSteps || !fetch(c, pc, &w)) return false;
      if (!decode_arm64_for_lifting(w, pc, pc, 1u, &d)) {
        Arm64RegEffects vreg_fb{};
        if (!decode_vreg_only_fallback(w, &vreg_fb)) return false;
        const uint64_t new_reads = vreg_fb.reads & ~s.written;
        bw.reads |= new_reads;
        const uint32_t new_vec_reads = static_cast<uint32_t>((new_reads >> 32u) & 0xFFu);
        if (new_vec_reads != 0u) {
          uint16_t wm = 0u;
          for (uint32_t k = 0u; k < 8u; ++k)
            if ((new_vec_reads & (1u << k)) != 0u) wm |= static_cast<uint16_t>(3u << (k * 2u));
          bw.vec_arg_widths = merge_vec_widths(bw.vec_arg_widths, wm);
        }
        s.written |= vreg_fb.writes;
        s.clobbers |= vreg_fb.may_write & kCalleeSaved;
        if ((vreg_fb.writes & vec(0u)) != 0u) {
          s.v0_state = 2u;
          s.v0_bits |= 4u;
        }
        continue;
      }
      if (d.kind == DEC_TRAP) {
        // REG-CALLEE-READS-TRAP: `cbz w0,L; ret; L: str w1,[x20]; brk` needs
        // X20 from its caller. So does `bl g; str w1,[x20]; brk`: an earlier
        // call in the block is no proof that the trap is not reached.
        bw.leaders[l].returns = true;
        bw.saw_noreturn_exit = true;
        break;
      }
      if (is_return(d)) {
        if ((s.x8_regs & 1u) != 0u) bw.x8_bad_use = true;
        bw.reads |= arm64_reg_effects(w, d).reads & ~s.written;
        bw.leave(s);
        break;
      }
      if (is_indirect_jump(d)) {
        if (d.kind == DEC_BR) {
          uint64_t jt[64]{};
          const uint32_t jn = resolve_callee_jump_table(c, entry, pc, d.rn, jt, 64u);
          if (jn > 0u) {
            const uint64_t br_reads = arm64_reg_effects(w, d).reads;
            if ((br_reads & static_cast<uint64_t>(s.x8_regs)) != 0u) bw.x8_bad_use = true;
            bw.reads |= br_reads & ~s.written;
            for (uint32_t ji = 0u; ji < jn; ++ji) bw.flow(jt[ji], s);
            break;
          }
        }
        if (((kPassed | arm64_reg_effects(w, d).reads) & static_cast<uint64_t>(s.x8_regs)) != 0u) {
          bw.x8_bad_use = true;
        }
        // An import stub or an unresolved table: unknown code that follows
        // AAPCS64 can use every argument register and the stack.
        // `br x9` also reads X9 itself.
        const bool sealed_local_blr =
            d.kind != DEC_SVC && s.sp != kNotStack && s.sp != kUnknownStack && s.sp < 0 &&
            ((kPassed & ~gp(30u) & ~s.written) == 0u);
        bw.reads |= (kPassed | arm64_reg_effects(w, d).reads) & ~s.written;
        bw.unknown_callee(s, !sealed_local_blr);
        bw.leave(s);
        break;
      }
      if (is_indirect_call(d) && hex::decompiler::get_user_decompile_context().is_chkstk_blr(pc)) {
        // ___chkstk_darwin probes stack depth in X9 and preserves X0..X8, X19..X30, V0..V31, SP.
        const uint64_t chk_reads = gp(9u) | arm64_reg_effects(w, d).reads;
        if ((chk_reads & static_cast<uint64_t>(s.x8_regs)) != 0u) bw.x8_bad_use = true;
        bw.reads |= chk_reads & ~s.written;
        s.flags_defined = false;
        s.off[10] = s.off[11] = s.off[16] = s.off[17] = kNotStack;
        s.off_inexact &= ~((1u << 10u) | (1u << 11u) | (1u << 16u) | (1u << 17u));
        s.x8_regs &= ~((1u << 10u) | (1u << 11u) | (1u << 16u) | (1u << 17u));
        continue;
      }
      if (is_indirect_call(d) || d.kind == DEC_SVC) {
        bw.has_calls = true;
        if (((kPassed | arm64_reg_effects(w, d).reads) & static_cast<uint64_t>(s.x8_regs)) != 0u) {
          bw.x8_bad_use = true;
        }
        s.x8_regs &= ~0x4007FFFFu;
        // Do not assume that the callee clobbers X0-X17. Darwin TLV
        // accessors and __chkstk_darwin preserve the argument registers, and
        // the caller goes on reading its own arguments from them.
        const bool sealed_local_blr =
            d.kind != DEC_SVC && s.sp != kNotStack && s.sp != kUnknownStack && s.sp < 0 &&
            ((kPassed & ~gp(30u) & ~s.written) == 0u);
        bw.reads |= (kPassed | arm64_reg_effects(w, d).reads) & ~s.written;
        bw.unknown_callee(s, !sealed_local_blr);
        for (uint32_t ni = 0u; ni < State::kMaxNz; ++ni)
          if ((s.nz_reg[ni] & 31u) < 19u) { s.nz_reg[ni] = 31u; s.nz_written[ni] = 0u; }
        continue;
      }
      if (d.kind == DEC_BL) {
        bw.has_calls = true;
        if (const Arm64KnownCallee* k = find_known(c, d.target_addr)) {
          const uint64_t x8_k_overlap = k->reads & static_cast<uint64_t>(s.x8_regs);
          if (!k->noreturn && x8_k_overlap != 0u) {
            if (k->writes_x0_buf && x8_k_overlap == gp(0u)) bw.x8_stored_to = true;
            else bw.x8_bad_use = true;
          }
          bw.apply_known_callee(s, *k);
          s.x8_regs &= ~0x4007FFFFu;
          for (uint32_t ni = 0u; ni < State::kMaxNz; ++ni)
            if ((s.nz_reg[ni] & 31u) < 19u) { s.nz_reg[ni] = 31u; s.nz_written[ni] = 0u; }
          if (k->noreturn) {
            bw.leaders[l].returns = true;
            bw.saw_noreturn_exit = true;
            break;
          }
          continue;
        }
        const uint32_t n = node_for(c, d.target_addr);
        if (n == UINT32_MAX || !add_edge_unique(c, n, self)) return false;
        const uint64_t x8_overlap = c.nodes[n].reads & static_cast<uint64_t>(s.x8_regs);
        if (x8_overlap != 0u && c.nodes[n].sp_exit != kNoExit) {
          if (x8_overlap == gp(8u) && c.nodes[n].x8_stored_to && !c.nodes[n].x8_bad_use) {
            bw.x8_stored_to = true;
          } else {
            bw.x8_bad_use = true;
          }
        }
        bw.apply_callee(s, c.nodes[n]);
        s.x8_regs &= ~static_cast<uint32_t>((0x4007FFFFULL | c.nodes[n].clobbers | (c.nodes[n].written & ~kCalleeSaved)) & 0x7FFFFFFFULL);
        for (uint32_t ni = 0u; ni < State::kMaxNz; ++ni) {
          const uint8_t nreg = static_cast<uint8_t>(s.nz_reg[ni] & 31u);
          if (nreg < 31u &&
              (nreg < 19u || (c.nodes[n].clobbers & gp(nreg)) != 0u)) {
            s.nz_reg[ni] = 31u;
            s.nz_written[ni] = 0u;
          }
        }
        if (c.nodes[n].sp_exit == kNoExit) {
          if (c.nodes[n].verified_noreturn) {
            bw.leaders[l].returns = true;
            bw.saw_noreturn_exit = true;
          }
          break;
        }
        continue;
      }
      if (d.kind == DEC_B || d.kind == DEC_B_TAIL) {
        if (const Arm64KnownCallee* k = find_known(c, d.target_addr)) {
          bw.has_calls = true;
          if (!k->noreturn && (k->reads & static_cast<uint64_t>(s.x8_regs)) != 0u) bw.x8_bad_use = true;
          bw.apply_known_callee(s, *k);
          s.x8_regs &= ~0x4007FFFFu;
          if (k->noreturn) {
            bw.leaders[l].returns = true;
            bw.saw_noreturn_exit = true;
          } else {
            bw.leave(s);
          }
          break;
        }
        bw.flow(d.target_addr, s);
        break;
      }
      if ((d.kind == DEC_B_COND || d.kind == DEC_COND_SEL || d.kind == DEC_CCMP_IMM ||
           d.kind == DEC_CCMP_REG || d.kind == DEC_FP_CCMP) && !s.flags_defined) {
        bw.uses_incoming_flags = true;
      }
      const Arm64RegEffects eff = arm64_reg_effects(w, d);
      const uint32_t rd_x8 = w & 31u;
      const uint32_t rm_x8 = (w >> 16u) & 31u;
      const bool mov64_x8 =
          d.kind == DEC_LOGIC_REG && (w & 0xFFE0FFE0u) == 0xAA0003E0u &&
          rm_x8 < 31u && ((s.x8_regs >> rm_x8) & 1u) != 0u;
      if ((eff.reads & static_cast<uint64_t>(s.x8_regs)) != 0u) {
        const bool is_gp_store = ((w >> 26u) & 1u) == 0u;
        const uint32_t rt2_x8 = (w >> 10u) & 31u;
        const bool pure_x8_store_base =
            (d.kind == DEC_MEM_STORE || d.kind == DEC_STP) &&
            d.rn < 31u && ((s.x8_regs >> d.rn) & 1u) != 0u &&
            (d.addr_mode != ADDR_REG_OFFSET || rm_x8 >= 31u || ((s.x8_regs >> rm_x8) & 1u) == 0u) &&
            (eff.writes & gp(d.rn)) == 0u &&
            (!is_gp_store ||
             ((rd_x8 >= 31u || ((s.x8_regs >> rd_x8) & 1u) == 0u) &&
              (d.kind != DEC_STP || rt2_x8 >= 31u || ((s.x8_regs >> rt2_x8) & 1u) == 0u)));
        if (pure_x8_store_base) bw.x8_stored_to = true;
        else if (!mov64_x8) bw.x8_bad_use = true;
      }
      step(c, pc, bw, s, w, d);
      for (uint32_t ni = 0u; ni < State::kMaxNz; ++ni) {
        const uint8_t nreg = static_cast<uint8_t>(s.nz_reg[ni] & 31u);
        if (nreg < 31u) {
          if ((eff.may_write & gp(nreg)) != 0u) {
            s.nz_reg[ni] = 31u;
            s.nz_written[ni] = 0u;
          } else {
            s.nz_written[ni] |= eff.writes;
          }
        }
      }
      s.x8_regs &= ~static_cast<uint32_t>(eff.may_write & 0x7FFFFFFFULL);
      if (mov64_x8 && rd_x8 < 31u) s.x8_regs |= (1u << rd_x8);
      if ((d.flags & DEC_FLAG_SETS_FLAGS) != 0u) s.flags_defined = true;
      if ((eff.writes & 1ULL) != 0u) s.x0_state = 2u;
      else if ((eff.may_write & 1ULL) != 0u) s.x0_state = 4u;
      if ((eff.writes & 2ULL) != 0u) s.x1_state = 2u;
      else if ((eff.may_write & 2ULL) != 0u) s.x1_state = 4u;
      if ((eff.writes & vec(0u)) != 0u) {
        const uint8_t wc = vec_write_width_code(w, d);
        s.v0_state = 2u;
        s.v0_bits = static_cast<uint8_t>(1u << (wc - 1u));
      } else if ((eff.may_write & vec(0u)) != 0u) {
        s.v0_state = 4u;
        s.v0_bits |= 4u;
      }
      if (is_cond_branch(d.kind)) {
        if ((d.kind == DEC_CBZ || d.kind == DEC_CBNZ) && (w & 31u) < 31u) {
          const uint8_t cr = static_cast<uint8_t>(w & 31u);
          const bool is64 = ((w >> 31u) & 1u) != 0u;
          const uint8_t key = static_cast<uint8_t>(cr | (is64 ? 0x80u : 0u));
          State s_zero = s;
          State s_nz = s;
          uint32_t slot = State::kMaxNz;
          for (uint32_t ni = 0u; ni < State::kMaxNz; ++ni) {
            const uint8_t e = s.nz_reg[ni];
            if ((e & 31u) == cr && (((e & 0x80u) != 0u) || !is64)) {
              s_nz.written |= s.nz_written[ni];
              if (e == key) slot = ni;
              break;
            }
          }
          if (slot == State::kMaxNz) {
            for (uint32_t ni = 0u; ni < State::kMaxNz; ++ni) {
              if (s.nz_reg[ni] == 31u) { slot = ni; break; }
            }
          }
          if (slot == State::kMaxNz) {
            for (uint32_t ni = 0u; ni < State::kMaxNz; ++ni) {
              if ((s.nz_reg[ni] & 31u) < 19u) { slot = ni; break; }
            }
          }
          if (slot < State::kMaxNz) {
            s_zero.nz_reg[slot] = key;
            s_zero.nz_written[slot] = kAll;
            s_nz.nz_reg[slot] = key;
            s_nz.nz_written[slot] = s_nz.written;
          }
          if (d.kind == DEC_CBZ) {
            bw.flow(d.target_addr, s_zero);
            bw.flow(pc + 4u, s_nz);
          } else {
            bw.flow(d.target_addr, s_nz);
            bw.flow(pc + 4u, s_zero);
          }
        } else {
          bw.flow(d.target_addr, s);
          bw.flow(pc + 4u, s);
        }
        break;
      }
    }
    bw.leaders[l].unpassed |= bw.reads & ~kPassed;
    bw.reads = reads_before | (bw.reads & kPassed);
  }
  if (bw.failed) return false;
  result->reads = bw.reads | bw.unpassed_reads();
  result->written = bw.exit_written;
  result->clobbers = bw.exit_clobbers | (bw.exit_sp == kNoExit ? 0u : bw.ever_clobbered_slot);
  result->sp_exit = bw.exit_sp;
  result->stack_hi = bw.stack_hi;
  result->abi_stack = bw.abi_stack;
  result->x0_ret = bw.exit_x0_ret;
  result->x1_ret = bw.exit_x1_ret;
  result->v0_ret = bw.exit_v0_ret;
  result->v0_ret_bits = bw.exit_v0_bits;
  result->vec_arg_widths = bw.vec_arg_widths;
  result->uses_incoming_flags = bw.uses_incoming_flags;
  result->has_calls = bw.has_calls;
  result->x8_stored_to = bw.x8_stored_to;
  result->x8_bad_use = bw.x8_bad_use;
  bool v_nr = (bw.exit_sp == kNoExit && bw.exit_x0_ret == 0u && bw.saw_noreturn_exit);
  if (v_nr) {
    for (uint32_t l = 0u; l < bw.leader_count; ++l) {
      if (bw.leaders[l].reached && !bw.leaders[l].returns) {
        v_nr = false;
        break;
      }
    }
  }
  result->verified_noreturn = v_nr;
  result->saw_noreturn_exit = bw.saw_noreturn_exit;
  result->saw_unknown_callee = bw.saw_unknown_callee;
  return true;
}

}  // namespace

static Arm64RegEffects named_effects(uint32_t w, const DecInsn& d) {
  const uint32_t rd = w & 31u, rn = (w >> 5u) & 31u, rm = (w >> 16u) & 31u, ra = (w >> 10u) & 31u;
  const bool fp_bank = ((w >> 26u) & 1u) != 0u;
  Arm64RegEffects e{};
  // NEON EOR Vd.8B/16B, Vn, Vn zeroes Vd without reading Vn.
  if ((w & 0xBFE0FC00u) == 0x2E201C00u && rn == rm) {
    e.writes = vec(rd);
    return e;
  }
  switch (d.kind) {
    case DEC_ADD_IMM:
    case DEC_SUB_IMM:
    case DEC_SP_ADD_IMM:
    case DEC_FP_FROM_SP:
    case DEC_SP_FROM_FP:
    case DEC_LOGIC_IMM:
    case DEC_UBFM:
    case DEC_SBFM:
    case DEC_BITOP:
      e.reads = gp(rn);
      e.writes = gp(rd);
      return e;
    case DEC_BFM:
      e.reads = gp(rn) | gp(rd);
      e.writes = gp(rd);
      return e;
    case DEC_ADD_REG:
    case DEC_SUB_REG:
    case DEC_ADD_EXT:
    case DEC_SUB_EXT:
    case DEC_LOGIC_REG:
      // EOR Wd/Xd, Wn/Xn, Wn/Xn with shift==0 (no invert, imm6==0) zeros rd without reading rn/rm.
      if ((w & 0x7FE0FC00u) == 0x4A000000u && rn == rm) {
        e.writes = gp(rd);
        return e;
      }
      e.reads = gp(rn) | gp(rm);
      e.writes = gp(rd);
      return e;
    case DEC_SHIFTV:
    case DEC_EXTR:
    case DEC_UDIV:
    case DEC_SDIV:
    case DEC_COND_SEL:
    case DEC_ADD_CARRY:
    case DEC_SMULH:
    case DEC_UMULH:
      e.reads = gp(rn) | gp(rm);
      e.writes = gp(rd);
      return e;
    case DEC_MADD:
    case DEC_MSUB:
    case DEC_SMADDL:
    case DEC_SMSUBL:
    case DEC_UMADDL:
    case DEC_UMSUBL:
      e.reads = gp(rn) | gp(rm) | gp(ra);
      e.writes = gp(rd);
      return e;
    case DEC_MOVZ:
    case DEC_MOVN:
    case DEC_ADR:
    case DEC_ADRP:
    case DEC_MRS:
      e.writes = gp(rd);
      return e;
    case DEC_MOVK:
      e.reads = gp(rd);
      e.writes = gp(rd);
      return e;
    case DEC_CCMP_IMM:
      e.reads = gp(rn);
      return e;
    case DEC_CCMP_REG:
      e.reads = gp(rn) | gp(rm);
      return e;
    case DEC_CBZ:
    case DEC_CBNZ:
    case DEC_TBZ:
    case DEC_TBNZ:
    case DEC_MSR:
      e.reads = gp(rd);
      return e;
    case DEC_B:
    case DEC_B_TAIL:
    case DEC_B_COND:
    case DEC_BL:
    case DEC_TRAP:
    case DEC_BARRIER:
    case DEC_CLREX:
      return e;
    case DEC_BLR:
    case DEC_BR:
    case DEC_RET:
      e.reads = gp(rn);
      return e;
    case DEC_NOP:
      // PRFM shares this kind. Its address registers count as read.
      if ((w & 0x3B000000u) == 0x39000000u || (w & 0x3B000000u) == 0x38000000u) {
        e.reads = gp(rn);
        if ((w & 0x3B200C00u) == 0x38200800u) e.reads |= gp(rm);
      }
      return e;
    case DEC_PAC:
      if ((w & 0xFFFFF01Fu) == 0xD503201Fu) {
        // Hint-space PAC encodings (ARM DDI 0487, System Hint instructions):
        // - CRm=3 (PACIAZ/PACIASP/PACIBZ/PACIBSP/AUTIAZ/AUTIASP/AUTIBZ/AUTIBSP)
        //   and XPACLRI (0xD50320FF) operate on X30 (with SP/XZR), never X16/X17.
        // - CRm=1 (PACIA1716/PACIB1716/AUTIA1716/AUTIB1716) operate on X17 using X16.
        const uint32_t crm = (w >> 8u) & 0xFu;
        const uint32_t op2 = (w >> 5u) & 0x7u;
        if (crm == 3u || (crm == 0u && op2 == 7u)) {
          e.reads = gp(30u);
          e.may_write = gp(30u);
        } else if (crm == 1u) {
          e.reads = gp(16u) | gp(17u);
          e.may_write = gp(17u);
        } else {
          e.reads = gp(16u) | gp(17u) | gp(30u);
          e.may_write = gp(17u) | gp(30u);
        }
        return e;
      }
      // DEC-R9-001: PACGA X2,X3,X4 (0x9ac43062) defines X2 without
      // reading it. Test with and without overlap in test_arm64_callee_reads_native.
      if (d.subop == PAC_GA) {
        e.reads = gp(rn) | gp(rm);
        e.writes = gp(rd);
        return e;
      }
      // PR #10194 DEC-R9-001. XPACI X0 (0xdac143e0) reads X0 only.
      // In DAC1 forms bits 20:16 are fixed, unlike PACGA's Rm.
      // Regression in test_arm64_callee_reads_native.cpp.
      e.reads = gp(rd) | gp(rn);
      if ((w >> 16) != 0xdac1u) e.reads |= gp(rm);
      e.may_write = gp(rd);
      return e;
    case DEC_LDR_LIT:
      e.writes = fp_bank ? vec(rd) : gp(rd);
      return e;
    case DEC_MEM_LOAD:
    case DEC_MEM_STORE: {
      e.reads = gp(rn);
      if (d.addr_mode == ADDR_REG_OFFSET) e.reads |= gp(rm);
      const uint64_t t = fp_bank ? vec(rd) : gp(rd);
      if (d.kind == DEC_MEM_LOAD) e.writes = t;
      else e.reads |= t;
      return e;
    }
    case DEC_LDP:
    case DEC_STP: {
      e.reads = gp(rn);
      const uint64_t t = fp_bank ? vec(rd) | vec(ra) : gp(rd) | gp(ra);
      if (d.kind == DEC_LDP) e.writes = t;
      else e.reads |= t;
      return e;
    }
    case DEC_ATOMIC_LDXR:
      e.reads = gp(rn);
      e.writes = gp(rd);
      if (d.subop == ATOMIC_LDXP || d.subop == ATOMIC_LDAXP) e.writes |= gp(ra);
      return e;
    case DEC_ATOMIC_STXR:
      e.reads = gp(rn) | gp(rd);
      if (d.subop == ATOMIC_STXP || d.subop == ATOMIC_STLXP) e.reads |= gp(ra);
      if (d.subop != ATOMIC_STLR) e.writes = gp(rm);
      return e;
    case DEC_ATOMIC_RMW:
    case DEC_ATOMIC_SWP:
      e.reads = gp(rn) | gp(rm);
      e.writes = gp(rd);
      return e;
    case DEC_ATOMIC_CAS:
      // CAS/CASP: every named register counts as read; CASP writes Rs and Rs+1.
      e.reads = gp(rd) | gp(rn) | gp(rm) | gp(ra);
      e.may_write = e.reads | gp(rm + 1u);
      return e;
    case DEC_FP_BINOP:
    case DEC_FP_CSEL:
      e.reads = vec(rn) | vec(rm);
      e.writes = vec(rd);
      return e;
    case DEC_FP_MADD:
      e.reads = vec(rn) | vec(rm) | vec(ra);
      e.writes = vec(rd);
      return e;
    case DEC_FP_UNOP:
    case DEC_FP_CVT:
      e.reads = vec(rn);
      e.writes = vec(rd);
      return e;
    case DEC_FP_CMP:
      e.reads = vec(rn);
      if (((w >> 3u) & 1u) == 0u) e.reads |= vec(rm);
      return e;
    case DEC_FP_CCMP:
      e.reads = vec(rn) | vec(rm);
      return e;
    case DEC_FP_MOV:
      if (d.subop == FP_MOV_TO_GP) {
        e.reads = vec(rn);
        e.writes = gp(rd);
      } else if (d.subop == FP_MOV_FROM_GP) {
        e.reads = gp(rn);
        e.writes = vec(rd);
      } else {
        if (d.subop != FP_MOV_IMM) e.reads = vec(rn);
        e.writes = vec(rd);
      }
      return e;
    case DEC_FP_CVT_INT:
      if (d.subop == FP_SCVTF || d.subop == FP_UCVTF) {
        e.reads = gp(rn);
        e.writes = vec(rd);
      } else if (d.subop == FP_FCVTZS || d.subop == FP_FCVTZU) {
        e.reads = vec(rn);
        e.writes = gp(rd);
      } else {
        e.reads = vec(rn) | vec(rd);
        e.writes = vec(rd);
      }
      return e;
    case DEC_SIMD_BINOP: {
      const bool merges = d.subop == SIMD_BSL || d.subop == SIMD_BIT || d.subop == SIMD_BIF ||
                          d.subop == SIMD_FMLA || d.subop == SIMD_FMLS;
      e.reads = vec(rn) | vec(rm) | (merges ? vec(rd) : 0ULL);
      e.writes = vec(rd);
      return e;
    }
    case DEC_SIMD_MOVI:
      // aux2 2 and 3 are ORR and BIC (vector, immediate), which modify Vd.
      if (d.aux2 >= 2u) e.reads = vec(rd);
      e.writes = vec(rd);
      return e;
    case DEC_SIMD_DUP:
      e.reads = d.subop == SIMD_DUP_GEN ? gp(rn) : vec(rn);
      e.writes = vec(rd);
      return e;
    case DEC_SIMD_UMOV:
    case DEC_SIMD_SMOV:
      e.reads = vec(rn);
      e.writes = gp(rd);
      return e;
    case DEC_SIMD_INS_GP:
      e.reads = gp(rn) | vec(rd);
      e.may_write = vec(rd);
      return e;
    case DEC_SIMD_INS_ELEM:
      e.reads = vec(rn) | vec(rd);
      e.may_write = vec(rd);
      return e;
    case DEC_SIMD_FP_UNOP:
    case DEC_SIMD_UNOP:
      e.reads = vec(rn) | vec(rd);
      e.may_write = vec(rd);
      return e;
    default:
      // ARMv8-A Advanced SIMD PMULL / PMULL2 (polynomial multiply long, sz=0 or sz=3).
      if ((w & 0xBF20FC00u) == 0x0E20E000u &&
          (((w >> 22u) & 3u) == 0u || ((w >> 22u) & 3u) == 3u)) {
        e.reads = vec(rn) | vec(rm);
        e.writes = vec(rd);
        return e;
      }
      // ARMv8-A Advanced SIMD FP by-element FMUL/FMULX (opcode 1001) and
      // FMLA/FMLS (opcode 0001/0101), single/double precision (bit 23 == 1).
      if ((w & 0x9F80F400u) == 0x0F809000u || (w & 0xDF80F400u) == 0x5F809000u) {
        e.reads = vec(rn) | vec(rm);
        e.writes = vec(rd);
        return e;
      }
      if ((w & 0xBF80B400u) == 0x0F801000u || (w & 0xFF80B400u) == 0x5F801000u) {
        e.reads = vec(rn) | vec(rm) | vec(rd);
        e.writes = vec(rd);
        return e;
      }
      // ARMv8-A Advanced SIMD shift by immediate (vector & scalar, immh != 0):
      // SSHR/USHR/SSRA/USRA/SRSHR/URSHR/SRSRA/URSRA/SHL/SLI/SRI/SHRN/etc.
      if (((w & 0x9F800400u) == 0x0F000400u || (w & 0xDF800400u) == 0x5F000400u) &&
          ((w >> 19u) & 0xFu) != 0u) {
        const uint32_t opc = (w >> 11u) & 0x1Fu;
        const bool u_bit = ((w >> 29u) & 1u) != 0u;
        const bool q_bit = ((w >> 30u) & 1u) != 0u;
        const bool reads_vd = (opc == 2u || opc == 6u || opc == 8u ||
                               (opc == 10u && u_bit) || (opc >= 16u && q_bit));
        e.reads = vec(rn) | (reads_vd ? vec(rd) : 0ULL);
        e.writes = vec(rd);
        return e;
      }
      // ARMv8-A Advanced SIMD load/store multiple structures (LD1..LD4 / ST1..ST4).
      if ((w & 0xBFBF0000u) == 0x0C000000u || (w & 0xBF800000u) == 0x0C800000u) {
        const bool is_load = ((w >> 22u) & 1u) != 0u;
        const bool post_idx = ((w >> 23u) & 1u) != 0u;
        const uint32_t opc = (w >> 12u) & 0xFu;
        uint32_t nreg = 0u;
        if (opc == 0x7u) nreg = 1u;
        else if (opc == 0xAu || opc == 0x8u) nreg = 2u;
        else if (opc == 0x6u || opc == 0x4u) nreg = 3u;
        else if (opc == 0x2u || opc == 0x0u) nreg = 4u;
        if (nreg != 0u) {
          uint64_t vmask = 0u;
          for (uint32_t k = 0u; k < nreg; ++k) vmask |= vec((rd + k) & 31u);
          e.reads = gp(rn) | (post_idx && rm != 31u ? gp(rm) : 0ULL);
          if (is_load) {
            e.writes = vmask | (post_idx ? gp(rn) : 0ULL);
          } else {
            e.reads |= vmask;
            e.writes = post_idx ? gp(rn) : 0ULL;
          }
          return e;
        }
      }
      // ARMv8-A Advanced SIMD load/store single structure (LD1..LD4 / LD1R..LD4R / ST1..ST4).
      if ((w & 0xBFBF0000u) == 0x0D000000u || (w & 0xBF800000u) == 0x0D800000u) {
        const bool is_load = ((w >> 22u) & 1u) != 0u;
        const bool post_idx = ((w >> 23u) & 1u) != 0u;
        const bool is_replicate = is_load && ((w & 0x0020C000u) == 0x0000C000u);
        const uint32_t r_bit = (w >> 21u) & 1u;
        const uint32_t op_hi = (w >> 13u) & 1u;
        const uint32_t nreg = is_replicate ? (1u + r_bit + op_hi * 2u) : (1u + r_bit + op_hi * 2u);
        uint64_t vmask = 0u;
        for (uint32_t k = 0u; k < nreg; ++k) vmask |= vec((rd + k) & 31u);
        e.reads = gp(rn) | (post_idx && rm != 31u ? gp(rm) : 0ULL);
        if (is_replicate) {
          e.writes = vmask | (post_idx ? gp(rn) : 0ULL);
        } else if (is_load) {
          e.reads |= vmask;
          e.may_write = vmask | (post_idx ? gp(rn) : 0ULL);
          e.writes = post_idx ? gp(rn) : 0ULL;
        } else {
          e.reads |= vmask;
          e.writes = post_idx ? gp(rn) : 0ULL;
        }
        return e;
      }
      // ARMv8-A Advanced SIMD EXT (extract vector from pair of vectors).
      // Encoding: 0 Q 101110 000 Rm 0 imm4 0 Rn Rd
      if ((w & 0xBFE08400u) == 0x2E000000u) {
        e.reads = vec(rn) | vec(rm);
        e.writes = vec(rd);
        return e;
      }
      // ARMv8-A Advanced SIMD scalar DUP (element) / MOV (scalar): 01011110 000 imm5 000001 Rn Rd
      if ((w & 0xFFE0FC00u) == 0x5E000400u) {
        e.reads = vec(rn);
        e.writes = vec(rd);
        return e;
      }
      // ARMv8-A Advanced SIMD two-register miscellaneous (REV64/REV32/REV16/CNT/NOT/RBIT/ABS/NEG/etc.).
      // Encoding: 0 Q U 01110 size 10000 opcode[4:0] 10 Rn Rd
      if ((w & 0x9F3E0C00u) == 0x0E200800u) {
        const uint32_t opc = (w >> 12u) & 0x1Fu;
        const bool q_bit = ((w >> 30u) & 1u) != 0u;
        const bool u_bit = ((w >> 29u) & 1u) != 0u;
        const bool reads_vd = (opc == 0x06u) || (q_bit && (opc == 0x12u || opc == 0x14u || (opc == 0x16u && !u_bit)));
        e.reads = vec(rn) | (reads_vd ? vec(rd) : 0ULL);
        e.writes = vec(rd);
        return e;
      }
      // ARMv8-A Advanced SIMD table lookup (TBL / TBX).
      // Encoding: 0 Q 001110 000 Rm 0 len[1:0] op 00 Rn Rd
      if ((w & 0xBFE08C00u) == 0x0E000000u) {
        const uint32_t nreg = ((w >> 13u) & 3u) + 1u;
        const bool is_tbx = ((w >> 12u) & 1u) != 0u;
        uint64_t tbl = 0u;
        for (uint32_t k = 0u; k < nreg; ++k) tbl |= vec((rn + k) & 31u);
        e.reads = tbl | vec(rm) | (is_tbx ? vec(rd) : 0ULL);
        e.writes = vec(rd);
        return e;
      }
      // Structure loads/stores, table lookups, by-element forms and anything
      // added later: every register that an encoding field can name, as the
      // first of a list of four where lists exist. Halfword by-element forms
      // have a 4-bit Vm: bit 20 of `sqdmulh v16.8h,v6.8h,v0.h[1]` is index.
      e.reads = gp(rd) | gp(rn) | gp(rm) | gp(ra) | vec(rm) | vec(rm & 15u) | vec(ra);
      for (uint32_t k = 0u; k < 4u; ++k) e.reads |= vec(rd + k) | vec(rn + k);
      e.may_write = gp(rd) | gp(rn) | vec(rd) | vec(rd + 1u) | vec(rd + 2u) | vec(rd + 3u);
      return e;
  }
}

Arm64RegEffects arm64_reg_effects(uint32_t w, const DecInsn& d) {
  Arm64RegEffects e = named_effects(w, d);
  if (d.addr_mode == ADDR_PRE_INDEX || d.addr_mode == ADDR_POST_INDEX) {
    const uint32_t rn = (w >> 5u) & 31u;
    const uint32_t rd = w & 31u;
    const uint32_t ra = (w >> 10u) & 31u;
    const bool fp_bank = ((w >> 26u) & 1u) != 0u;
    const bool pair = d.kind == DEC_LDP || d.kind == DEC_STP;
    const bool mem = pair || d.kind == DEC_MEM_LOAD || d.kind == DEC_MEM_STORE;
    // Writeback when Rn overlaps a GP transfer register is constrained unpredictable.
    const bool overlap = !fp_bank && (rn == rd || (pair && rn == ra));
    const uint64_t wb = gp(rn);
    if (mem && !overlap) e.writes |= wb;
    e.may_write |= wb;
  }
  e.may_write |= e.writes;
  return e;
}

bool verify_arm64_word_accessor(const Arm64CodeRegion& body) {
  if (!body.words || !body.count) return false;
  Ctx c{};
  c.regions = &body;
  c.region_count = 1u;
  return is_word_accessor(c, body.va);
}

HexStatus analyze_arm64_callee_reads(hex::Arena& scratch, const Arm64CodeRegion* regions, uint32_t region_count,
                                     const uint64_t* targets, uint32_t target_count, Arm64CalleeReads* out,
                                     uint64_t* missing, uint32_t missing_cap, uint32_t* missing_count,
                                     const Arm64KnownCallee* known, uint32_t known_count,
                                     const Arm64RodataRegion* rodata, uint32_t rodata_count) {
  if (missing_count) *missing_count = 0u;
  if ((target_count && (!targets || !out)) || (region_count && !regions) || (known_count && !known)) {
    return HEX_ERR_INVALID_ARG;
  }
  for (uint32_t i = 0u; i < target_count; ++i) out[i] = Arm64CalleeReads{targets[i], ~0ULL, true};
  if (!target_count) return HEX_OK;
  hex::ArenaScope scope(scratch);
  Ctx c{};
  c.scratch = &scratch;
  c.regions = regions;
  c.region_count = region_count;
  c.rodata = rodata;
  c.rodata_count = rodata_count;
  if (known && known_count > 1u) {
    auto* sorted_known = scratch.alloc<Arm64KnownCallee>(known_count);
    if (!sorted_known) return HEX_ERR_OOM;
    for (uint32_t i = 0u; i < known_count; ++i) sorted_known[i] = known[i];
    // Shell sort (freestanding, no std::sort dependency).
    for (uint32_t gap = known_count >> 1u; gap > 0u; gap >>= 1u) {
      for (uint32_t i = gap; i < known_count; ++i) {
        const Arm64KnownCallee tmp = sorted_known[i];
        uint32_t j = i;
        while (j >= gap && sorted_known[j - gap].target > tmp.target) {
          sorted_known[j] = sorted_known[j - gap];
          j -= gap;
        }
        sorted_known[j] = tmp;
      }
    }
    c.known = sorted_known;
    c.known_count = known_count;
  } else {
    c.known = known;
    c.known_count = known_count;
  }
  c.nodes = scratch.alloc<Node>(kMaxNodes);
  c.node_hash = hex::arena_alloc_zeroed<uint32_t>(scratch, 2u * kMaxNodes);
  c.edges = scratch.alloc<Edge>(kMaxEdges);
  c.queue = scratch.alloc<uint32_t>(kMaxNodes + 1u);
  if (!c.nodes || !c.node_hash || !c.edges || !c.queue) return HEX_ERR_OOM;
  c.missing = missing;
  c.missing_cap = missing ? missing_cap : 0u;
  for (uint32_t i = 0u; i < target_count; ++i)
    if (node_for(c, targets[i]) == UINT32_MAX) break;

  // reads/stack_hi/x0_ret only grow and written only shrinks, so this terminates.
  // If kMaxTotalSteps stops the worklist early, taint any queued/aborted node
  // and its transitive callers so already-converged sibling targets are kept.
  bool converged = true;
  uint32_t aborted_node = UINT32_MAX;
  while (c.head != c.tail) {
    const uint32_t n = c.queue[c.head];
    c.head = (c.head + 1u) % (kMaxNodes + 1u);
    c.nodes[n].queued = false;
    uint32_t kept = 0u;
    for (uint32_t k = 0u; k < c.edge_count; ++k)
      if (c.edges[k].caller != n) c.edges[kept++] = c.edges[k];
    c.edge_count = kept;
    Node next{};
    if (!analyze_body(c, n, &next)) {
      next.reads = kAll;
      next.written = 0u;
      next.clobbers = 0u;
      next.sp_exit = 0;
      // Unmapped, undecodable or too large: ordinary unknown code.
      next.stack_hi = 0;
      next.abi_stack = true;
      next.x0_ret = 4u;
      next.x1_ret = 4u;
      next.v0_ret = 4u;
      next.v0_ret_bits = 4u;
      next.vec_arg_widths = 0xFFFFu;
    }
    if (c.steps > kMaxTotalSteps) {
      converged = false;
      aborted_node = n;
      break;
    }
    Node& cur = c.nodes[n];
    // This local fact never depends on another node's summary.
    cur.entry_gp_inputs = next.entry_gp_inputs;
    next.reads |= cur.reads;
    next.written &= cur.written;
    next.clobbers |= cur.clobbers;
    next.x0_ret |= cur.x0_ret;
    next.x1_ret |= cur.x1_ret;
    next.v0_ret |= cur.v0_ret;
    next.v0_ret_bits |= cur.v0_ret_bits;
    next.vec_arg_widths = merge_vec_widths(next.vec_arg_widths, cur.vec_arg_widths);
    next.uses_incoming_flags = next.uses_incoming_flags || cur.uses_incoming_flags;
    next.has_calls = next.has_calls || cur.has_calls;
    next.x8_stored_to = next.x8_stored_to || cur.x8_stored_to;
    next.x8_bad_use = next.x8_bad_use || cur.x8_bad_use;
    next.saw_unknown_callee = next.saw_unknown_callee || cur.saw_unknown_callee;
    if (cur.sp_exit != kNoExit && next.sp_exit != cur.sp_exit) next.sp_exit = kUnknownStack;
    next.abi_stack = next.abi_stack || cur.abi_stack;
    if (cur.stack_hi > next.stack_hi) next.stack_hi = cur.stack_hi;
    if (next.reads == cur.reads && next.written == cur.written && next.clobbers == cur.clobbers &&
        next.sp_exit == cur.sp_exit && next.stack_hi == cur.stack_hi && next.abi_stack == cur.abi_stack &&
        next.x0_ret == cur.x0_ret && next.x1_ret == cur.x1_ret && next.v0_ret == cur.v0_ret && next.v0_ret_bits == cur.v0_ret_bits &&
        next.vec_arg_widths == cur.vec_arg_widths &&
        next.uses_incoming_flags == cur.uses_incoming_flags &&
        next.has_calls == cur.has_calls &&
        next.x8_stored_to == cur.x8_stored_to &&
        next.x8_bad_use == cur.x8_bad_use &&
        next.saw_unknown_callee == cur.saw_unknown_callee &&
        next.verified_noreturn == cur.verified_noreturn &&
        next.saw_noreturn_exit == cur.saw_noreturn_exit) continue;
    cur.reads = next.reads;
    cur.written = next.written;
    cur.clobbers = next.clobbers;
    cur.sp_exit = next.sp_exit;
    cur.stack_hi = next.stack_hi;
    cur.abi_stack = next.abi_stack;
    cur.x0_ret = next.x0_ret;
    cur.x1_ret = next.x1_ret;
    cur.v0_ret = next.v0_ret;
    cur.v0_ret_bits = next.v0_ret_bits;
    cur.vec_arg_widths = next.vec_arg_widths;
    cur.uses_incoming_flags = next.uses_incoming_flags;
    cur.has_calls = next.has_calls;
    cur.x8_stored_to = next.x8_stored_to;
    cur.x8_bad_use = next.x8_bad_use;
    cur.saw_unknown_callee = next.saw_unknown_callee;
    cur.verified_noreturn = next.verified_noreturn;
    cur.saw_noreturn_exit = cur.saw_noreturn_exit || next.saw_noreturn_exit;
    for (uint32_t k = 0u; k < c.edge_count; ++k)
      if (c.edges[k].callee == n) enqueue(c, c.edges[k].caller);
  }
  if (converged && c.node_count > 0u) {
    // Closed mutually-recursive noreturn SCC proof: if a set S of nodes has no
    // return path, no indirect/unmapped/poisoned exit, and every outgoing call
    // edge stays in S or hits a verified_noreturn node (with >=1 noreturn exit),
    // then no execution starting in S can ever return.
    bool* in_nr_set = hex::arena_alloc_zeroed<bool>(scratch, c.node_count);
    if (in_nr_set) {
      bool any_cand = false;
      for (uint32_t i = 0u; i < c.node_count; ++i) {
        const Node& nd = c.nodes[i];
        if (!nd.verified_noreturn && nd.sp_exit == kNoExit && nd.x0_ret == 0u &&
            !nd.abi_stack && !nd.uses_incoming_flags && !nd.x8_bad_use &&
            nd.reads != kAll) {
          in_nr_set[i] = true;
          any_cand = true;
        }
      }
      if (any_cand) {
        for (bool pruned = true; pruned;) {
          pruned = false;
          for (uint32_t k = 0u; k < c.edge_count; ++k) {
            const Edge& e = c.edges[k];
            if (e.caller < c.node_count && e.callee < c.node_count &&
                in_nr_set[e.caller] && !in_nr_set[e.callee] &&
                !c.nodes[e.callee].verified_noreturn) {
              in_nr_set[e.caller] = false;
              pruned = true;
            }
          }
        }
        // Require reachability to a proven noreturn exit (saw_noreturn_exit or edge to verified_noreturn).
        bool* reaches_nr = hex::arena_alloc_zeroed<bool>(scratch, c.node_count);
        if (reaches_nr) {
          for (uint32_t i = 0u; i < c.node_count; ++i) {
            if (in_nr_set[i] && c.nodes[i].saw_noreturn_exit) reaches_nr[i] = true;
          }
          for (bool grew = true; grew;) {
            grew = false;
            for (uint32_t k = 0u; k < c.edge_count; ++k) {
              const Edge& e = c.edges[k];
              if (e.caller < c.node_count && e.callee < c.node_count &&
                  in_nr_set[e.caller] && !reaches_nr[e.caller] &&
                  (reaches_nr[e.callee] || c.nodes[e.callee].verified_noreturn)) {
                reaches_nr[e.caller] = true;
                grew = true;
              }
            }
          }
          bool promoted = false;
          for (uint32_t i = 0u; i < c.node_count; ++i) {
            if (in_nr_set[i] && reaches_nr[i]) {
              c.nodes[i].verified_noreturn = true;
              promoted = true;
              for (uint32_t k = 0u; k < c.edge_count; ++k) {
                if (c.edges[k].callee == i) enqueue(c, c.edges[k].caller);
              }
            }
          }
          // Re-run worklist for any callers of the newly promoted noreturn SCC.
          while (promoted && c.head != c.tail) {
            const uint32_t n = c.queue[c.head];
            c.head = (c.head + 1u) % (kMaxNodes + 1u);
            c.nodes[n].queued = false;
            Node next{};
            if (!analyze_body(c, n, &next)) {
              if (c.steps >= kMaxTotalSteps) {
                converged = false;
                aborted_node = n;
                break;
              }
              next.reads = kAll;
              next.written = 0u;
              next.clobbers = kCalleeSaved;
              next.sp_exit = kUnknownStack;
              next.stack_hi = kUnbounded;
              next.abi_stack = true;
              next.x0_ret = 4u;
              next.x1_ret = 4u;
              next.v0_ret = 4u;
              next.v0_ret_bits = 0u;
              next.uses_incoming_flags = true;
              next.x8_bad_use = true;
              next.verified_noreturn = false;
            }
            Node& cur = c.nodes[n];
            if (cur.verified_noreturn) next.verified_noreturn = true;
            next.reads |= cur.reads;
            next.clobbers |= cur.clobbers;
            next.x0_ret |= cur.x0_ret;
            next.x1_ret |= cur.x1_ret;
            next.v0_ret |= cur.v0_ret;
            next.v0_ret_bits |= cur.v0_ret_bits;
            next.vec_arg_widths = merge_vec_widths(cur.vec_arg_widths, next.vec_arg_widths);
            next.uses_incoming_flags = next.uses_incoming_flags || cur.uses_incoming_flags;
            next.has_calls = next.has_calls || cur.has_calls;
            next.x8_stored_to = next.x8_stored_to || cur.x8_stored_to;
            next.x8_bad_use = next.x8_bad_use || cur.x8_bad_use;
            next.saw_unknown_callee = next.saw_unknown_callee || cur.saw_unknown_callee;
            if (cur.sp_exit != kNoExit && next.sp_exit != cur.sp_exit) next.sp_exit = kUnknownStack;
            next.abi_stack = next.abi_stack || cur.abi_stack;
            if (cur.stack_hi > next.stack_hi) next.stack_hi = cur.stack_hi;
            if (next.reads == cur.reads && next.written == cur.written && next.clobbers == cur.clobbers &&
                next.sp_exit == cur.sp_exit && next.stack_hi == cur.stack_hi && next.abi_stack == cur.abi_stack &&
                next.x0_ret == cur.x0_ret && next.x1_ret == cur.x1_ret && next.v0_ret == cur.v0_ret && next.v0_ret_bits == cur.v0_ret_bits &&
                next.vec_arg_widths == cur.vec_arg_widths &&
                next.uses_incoming_flags == cur.uses_incoming_flags &&
                next.has_calls == cur.has_calls &&
                next.x8_stored_to == cur.x8_stored_to &&
                next.x8_bad_use == cur.x8_bad_use &&
                next.saw_unknown_callee == cur.saw_unknown_callee &&
                next.verified_noreturn == cur.verified_noreturn) continue;
            cur.reads = next.reads;
            cur.written = next.written;
            cur.clobbers = next.clobbers;
            cur.sp_exit = next.sp_exit;
            cur.stack_hi = next.stack_hi;
            cur.abi_stack = next.abi_stack;
            cur.x0_ret = next.x0_ret;
            cur.x1_ret = next.x1_ret;
            cur.v0_ret = next.v0_ret;
            cur.v0_ret_bits = next.v0_ret_bits;
            cur.vec_arg_widths = next.vec_arg_widths;
            cur.uses_incoming_flags = next.uses_incoming_flags;
            cur.has_calls = next.has_calls;
            cur.x8_stored_to = next.x8_stored_to;
            cur.x8_bad_use = next.x8_bad_use;
            cur.saw_unknown_callee = next.saw_unknown_callee;
            cur.verified_noreturn = next.verified_noreturn;
            for (uint32_t k = 0u; k < c.edge_count; ++k)
              if (c.edges[k].callee == n) enqueue(c, c.edges[k].caller);
          }
        }
      }
    }
  }
  if (missing_count) *missing_count = c.missing_count;
  bool* tainted = nullptr;
  if (!converged) {
    tainted = hex::arena_alloc_zeroed<bool>(scratch, c.node_count);
    if (!tainted) return HEX_OK;
    for (uint32_t i = 0u; i < c.node_count; ++i)
      if (c.nodes[i].queued) tainted[i] = true;
    if (aborted_node < c.node_count) tainted[aborted_node] = true;
    for (bool changed = true; changed;) {
      changed = false;
      for (uint32_t k = 0u; k < c.edge_count; ++k) {
        const Edge& e = c.edges[k];
        if (e.callee < c.node_count && e.caller < c.node_count &&
            tainted[e.callee] && !tainted[e.caller]) {
          tainted[e.caller] = true;
          changed = true;
        }
      }
    }
  }
  for (uint32_t i = 0u; i < target_count; ++i) {
    const uint32_t n = node_for(c, targets[i]);
    if (n == UINT32_MAX || c.nodes[n].queued || (tainted && tainted[n])) continue;
    // This fact concerns only the prefix before any unexamined code.
    // Keep the complete ABI proof below independent and fail closed.
    out[i].replaces_x0 = replaces_x0_before_call(c, targets[i], out[i].overwrites_void_x0);
    // Outlined fragments use their caller's locals in X9-X29, change X19-X29 or
    // move SP. A C call expresses none of that, so nothing may be concluded
    // from the argument registers of such a callee.
    const Node& f = c.nodes[n];
    if ((f.reads & ~kPassed) != 0u || f.clobbers != 0u || (f.sp_exit != 0 && f.sp_exit != kNoExit)) continue;
    out[i].reads = c.nodes[n].reads;
    out[i].entry_gp_inputs = f.entry_gp_inputs;
    out[i].stack = c.nodes[n].stack_hi != 0 || c.nodes[n].abi_stack;
    out[i].word_accessor = !out[i].stack && f.reads == (gp(30u) | gp(0u)) && f.entry_gp_inputs == 1u &&
                           is_word_accessor(c, targets[i]);
    // General display-only GP + FP/vector prefix contract (REG-ARM64-GP-CONTRACT).
    // Fail closed if any stack/X8/flag read, non-contiguous GP or V mask,
    // missing conforming RET, or poisoned/inconsistent X0/V0 definition exists.
    // Pure passthrough|defined (3u) without unknown-callee poisoning (4u) and
    // without stack access is soundly a value-returning function.
    const uint32_t gp_mask = static_cast<uint32_t>(f.reads & 0xFFu);
    const uint32_t vec_mask = static_cast<uint32_t>((f.reads >> 32u) & 0xFFu);
    const bool contiguous_gp = ((gp_mask + 1u) & gp_mask) == 0u;
    const bool contiguous_vec = ((vec_mask + 1u) & vec_mask) == 0u;
    const bool x0_poisoned = (f.x0_ret & 4u) != 0u;
    const bool x0_void_only = (f.x0_ret == 1u || f.x0_ret == 8u || f.x0_ret == 9u);
    const bool x0_mixed_nonret = !out[i].stack && ((f.x0_ret & ~11u) == 0u) && (f.x0_ret != 0u);
    const bool x0_ok = !x0_poisoned &&
                       (x0_void_only || f.x0_ret == 2u || x0_mixed_nonret);
    const bool v0_poisoned = (f.v0_ret & 4u) != 0u;
    const bool v0_void_only = (f.v0_ret == 1u || f.v0_ret == 8u || f.v0_ret == 9u);
    const bool v0_scalar_ret = !v0_poisoned &&
                               (f.v0_ret == 2u || (!out[i].stack && f.v0_ret == 3u && vec_mask != 0u)) &&
                               (f.v0_ret_bits == 1u || f.v0_ret_bits == 2u);
    const bool v0_ok = (vec_mask == 0u) || (!v0_poisoned && (v0_void_only || v0_scalar_ret));
    const bool exit_ok = (f.sp_exit == 0 && x0_ok && v0_ok) || f.verified_noreturn;
    if (!f.saw_unknown_callee && !out[i].stack && !f.uses_incoming_flags && exit_ok && out[i].never_reads_gp(8u) &&
        contiguous_vec) {
      uint8_t argc = 0u;
      for (uint32_t m = gp_mask; m != 0u; m >>= 1u) ++argc;
      uint8_t vec_argc = 0u;
      for (uint32_t m = vec_mask; m != 0u; m >>= 1u) ++vec_argc;
      out[i].proven_gp_contract = contiguous_gp;
      out[i].proven_sparse_gp_contract = !contiguous_gp;
      out[i].proven_noreturn = f.verified_noreturn;
      out[i].proven_gp_argc = argc;
      out[i].proven_gp_mask = static_cast<uint8_t>(gp_mask);
      out[i].proven_gp_returns_x0 = (f.x0_ret == 2u) || (f.x0_ret == 3u && !x0_poisoned && (gp_mask & 1u) != 0u);
      out[i].proven_gp_returns_x0_x1 = (f.x0_ret == 2u) && (f.x1_ret == 2u) && !v0_scalar_ret;
      out[i].proven_gp_passthrough_x0 = !x0_poisoned && f.x0_ret == 1u && (gp_mask & 1u) != 0u;
      out[i].proven_vec_argc = vec_argc;
      if (v0_scalar_ret && !out[i].proven_gp_returns_x0) {
        out[i].proven_vec_ret = (f.v0_ret_bits == 1u) ? 32u : 64u;
      }
      for (uint8_t k = 0u; k < vec_argc; ++k) {
        const uint8_t code = static_cast<uint8_t>((f.vec_arg_widths >> (k * 2u)) & 3u);
        out[i].proven_vec_arg_bits[k] = (code == 1u) ? 32u : (code == 2u) ? 64u : 128u;
      }
    } else if (!f.saw_unknown_callee && !out[i].stack && !f.uses_incoming_flags &&
               f.clobbers == 0u && f.sp_exit == 0 && !out[i].never_reads_gp(8u) &&
               f.x8_stored_to && !f.x8_bad_use && !x0_poisoned && !v0_poisoned &&
               contiguous_vec) {
      uint8_t argc = 0u;
      for (uint32_t m = gp_mask; m != 0u; m >>= 1u) ++argc;
      uint8_t vec_argc = 0u;
      for (uint32_t m = vec_mask; m != 0u; m >>= 1u) ++vec_argc;
      out[i].proven_sret_x8 = true;
      out[i].proven_sparse_gp_contract = !contiguous_gp;
      out[i].proven_gp_argc = argc;
      out[i].proven_gp_mask = static_cast<uint8_t>(gp_mask);
      out[i].proven_gp_returns_x0 = false;
      out[i].proven_vec_argc = vec_argc;
      out[i].proven_vec_ret = 0u;
      for (uint8_t k = 0u; k < vec_argc; ++k) {
        const uint8_t code = static_cast<uint8_t>((f.vec_arg_widths >> (k * 2u)) & 3u);
        out[i].proven_vec_arg_bits[k] = (code == 1u) ? 32u : (code == 2u) ? 64u : 128u;
      }
    } else if (!f.saw_unknown_callee && out[i].stack && f.stack_hi > 0 && f.stack_hi != kUnbounded && !f.abi_stack &&
               !f.uses_incoming_flags && f.clobbers == 0u && contiguous_gp && exit_ok &&
               out[i].never_reads_gp(8u) &&
               contiguous_vec) {
      uint8_t argc = 0u;
      for (uint32_t m = gp_mask; m != 0u; m >>= 1u) ++argc;
      uint8_t vec_argc = 0u;
      for (uint32_t m = vec_mask; m != 0u; m >>= 1u) ++vec_argc;
      out[i].proven_fixed_stack_contract = true;
      out[i].proven_stack_hi = static_cast<uint32_t>(f.stack_hi);
      out[i].proven_gp_argc = argc;
      out[i].proven_gp_mask = static_cast<uint8_t>(gp_mask);
      out[i].proven_vec_argc = vec_argc;
      out[i].proven_noreturn = f.verified_noreturn;
      out[i].proven_gp_returns_x0 = (f.x0_ret == 2u) || (f.x0_ret == 3u && !x0_poisoned && (gp_mask & 1u) != 0u);
      out[i].proven_gp_passthrough_x0 = !x0_poisoned && f.x0_ret == 1u && (gp_mask & 1u) != 0u;
      if (v0_scalar_ret && !out[i].proven_gp_returns_x0) {
        out[i].proven_vec_ret = (f.v0_ret_bits == 1u) ? 32u : 64u;
      }
    }
  }
  return HEX_OK;
}

uint32_t collect_arm64_direct_targets(const uint32_t* words, uint32_t word_count, uint64_t base,
                                      uint64_t* out, uint32_t cap) {
  uint32_t n = 0u;
  const uint64_t bytes = static_cast<uint64_t>(word_count) * 4u;
  for (uint32_t i = 0u; i < word_count; ++i) {
    const uint32_t w = words[i];
    const uint32_t op = w >> 26u;
    bool is_bl = false;
    int64_t imm = 0;
    if (op == 0x25u || op == 0x05u) {
      is_bl = (op == 0x25u);
      imm = static_cast<int64_t>(w & 0x3FFFFFFu);
      if (imm & 0x2000000) imm -= 0x4000000;
    } else if ((w & 0xff000010u) == 0x54000000u || (w & 0x7e000000u) == 0x34000000u) {
      // REG-ARM64-COND-TAIL-TARGETS (test_cond_tail_targets): out-of-function
      // B.cond and CBZ/CBNZ are conditional tail-calls; include them so callee
      // lookup and missing-target reporting do not miss external targets.
      imm = static_cast<int64_t>((w >> 5u) & 0x7FFFFu);
      if (imm & 0x40000) imm -= 0x80000;
    } else if ((w & 0x7e000000u) == 0x36000000u) {
      // Out-of-function TBZ/TBNZ conditional tail-call.
      imm = static_cast<int64_t>((w >> 5u) & 0x3FFFu);
      if (imm & 0x2000) imm -= 0x4000;
    } else {
      continue;
    }
    const uint64_t t = base + 4u * static_cast<uint64_t>(i) + static_cast<uint64_t>(imm * 4);
    if (!is_bl && t >= base && t - base < bytes) continue;
    uint32_t k = 0u;
    while (k < n && out[k] != t) ++k;
    if (k == n && n < cap) out[n++] = t;
  }
  return n;
}

const Arm64CalleeReads* find_callee_reads(const Arm64CalleeReads* table, uint32_t count, uint64_t target) {
  for (uint32_t i = 0u; i < count; ++i)
    if (table[i].target == target) return &table[i];
  return nullptr;
}

}  // namespace hex::decompiler::ir
