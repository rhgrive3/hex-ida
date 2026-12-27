#include "decompiler/ir/ir_decompile.hpp"
#include "decompiler/ir/ir_shadow.hpp"

#include "cfg/cfg_engine.hpp"
#include "decompiler/ir/arm64_decode.hpp"
#include "hex_core/types.hpp"

namespace {

struct IrShadowState {
  HexIrShadowStats v1;
  HexIrShadowStatsV2 v2;
};

IrShadowState g_ir_shadow_stats = {
    {
        HEX_IR_SHADOW_STATS_MAGIC,
        HEX_IR_SHADOW_STATS_VERSION,
        static_cast<uint32_t>(sizeof(HexIrShadowStats)),
        0u, 0u, 0u,
        static_cast<int32_t>(HEX_OK),
        static_cast<uint32_t>(HEX_IR_SHADOW_REASON_OK),
        0u, 0u, {0u}, {0u},
    },
    {
        HEX_IR_SHADOW_STATS_V2_MAGIC,
        HEX_IR_SHADOW_STATS_V2_VERSION,
        static_cast<uint32_t>(sizeof(HexIrShadowStatsV2)),
        0u, 0u, 0u, 0u, 0u, 0u, 0u, {0u}, {0u}, {0u},
    },
};

void reset_shadow_stats_internal() {
  hex::mem_set(&g_ir_shadow_stats, 0, sizeof(g_ir_shadow_stats));
  g_ir_shadow_stats.v1.magic = HEX_IR_SHADOW_STATS_MAGIC;
  g_ir_shadow_stats.v1.version = HEX_IR_SHADOW_STATS_VERSION;
  g_ir_shadow_stats.v1.size = static_cast<uint32_t>(sizeof(HexIrShadowStats));
  g_ir_shadow_stats.v1.last_status = static_cast<int32_t>(HEX_OK);
  g_ir_shadow_stats.v1.last_reason = static_cast<uint32_t>(HEX_IR_SHADOW_REASON_OK);
  g_ir_shadow_stats.v2.magic = HEX_IR_SHADOW_STATS_V2_MAGIC;
  g_ir_shadow_stats.v2.version = HEX_IR_SHADOW_STATS_V2_VERSION;
  g_ir_shadow_stats.v2.size = static_cast<uint32_t>(sizeof(HexIrShadowStatsV2));
}

void record_shadow_v2_result(
    int32_t adopted_tier,
    bool ok,
    uint32_t failed_stage,
    uint32_t loss_flags,
    uint32_t text_len) {
  HexIrShadowStatsV2& v2 = g_ir_shadow_stats.v2;
  v2.magic = HEX_IR_SHADOW_STATS_V2_MAGIC;
  v2.version = HEX_IR_SHADOW_STATS_V2_VERSION;
  v2.size = static_cast<uint32_t>(sizeof(HexIrShadowStatsV2));
  v2.total_runs += 1u;
  if (ok) {
    v2.succeeded += 1u;
    if (loss_flags != 0u) {
      v2.partial_count += 1u;
    }
  } else {
    v2.failed += 1u;
    if (failed_stage < HEX_IR_SHADOW_V2_MAX_STAGES) {
      v2.stage_failures[failed_stage] += 1u;
    }
  }
  v2.last_failed_stage = failed_stage;
  v2.last_loss_flags = loss_flags;
  v2.last_text_len = text_len;
  if (adopted_tier >= 0 &&
      static_cast<uint32_t>(adopted_tier) < HEX_IR_SHADOW_MAX_TIERS) {
    const uint32_t idx = static_cast<uint32_t>(adopted_tier);
    v2.tier_runs[idx] += 1u;
    if (ok) {
      v2.tier_succeeded[idx] += 1u;
    }
  }
}

void run_shadow_v2_isolated(
    hex::Arena& scratch,
    int32_t adopted_tier,
    const uint32_t* words,
    uint32_t word_count,
    uint64_t base_addr) {
  hex::ArenaScope v2_scope(scratch);
  if (!words || word_count == 0u) {
    record_shadow_v2_result(
        adopted_tier, false,
        static_cast<uint32_t>(hex::decompiler::ir::IRV2_DECODE), 0u, 0u);
    return;
  }
  const size_t cap = scratch.capacity();
  const size_t used = scratch.used();
  const size_t avail = (cap > used) ? (cap - used) : 0u;
  size_t emit_cap = avail / 4u;
  if (emit_cap > 262144u) emit_cap = 262144u;
  if (emit_cap < 4096u) {
    record_shadow_v2_result(
        adopted_tier, false,
        static_cast<uint32_t>(hex::decompiler::ir::IRV2_OOM), 0u, 0u);
    return;
  }
  uint8_t* emit_buf = scratch.alloc<uint8_t>(emit_cap);
  if (!emit_buf) {
    record_shadow_v2_result(
        adopted_tier, false,
        static_cast<uint32_t>(hex::decompiler::ir::IRV2_OOM), 0u, 0u);
    return;
  }
  hex::Arena tmp_emit;
  tmp_emit.init_fixed(emit_buf, emit_cap);

  hex::decompiler::ir::IrV2Inputs in{};
  in.words = words;
  in.word_count = word_count;
  in.base_addr = base_addr;
  hex::decompiler::ir::IrV2Result res{};
  const HexStatus st = hex::decompiler::ir::decompile_arm64_ir_v2(
      tmp_emit, scratch, in, &res);
  record_shadow_v2_result(
      adopted_tier,
      st == HEX_OK,
      static_cast<uint32_t>(res.failed_stage),
      res.loss_flags,
      res.text_len);
}

HexStatus record_shadow_result(
    int32_t adopted_tier,
    HexStatus status,
    HexIrShadowReason reason,
    uint32_t node_count,
    uint32_t work_used) {
  HexIrShadowStats& v1 = g_ir_shadow_stats.v1;
  v1.magic = HEX_IR_SHADOW_STATS_MAGIC;
  v1.version = HEX_IR_SHADOW_STATS_VERSION;
  v1.size = static_cast<uint32_t>(sizeof(HexIrShadowStats));
  v1.total_runs += 1u;
  if (status == HEX_OK) {
    v1.succeeded += 1u;
  } else {
    v1.failed += 1u;
  }
  v1.last_status = static_cast<int32_t>(status);
  v1.last_reason = static_cast<uint32_t>(reason);
  v1.last_node_count = node_count;
  v1.last_work_used = work_used;

  if (adopted_tier >= 0 &&
      static_cast<uint32_t>(adopted_tier) < HEX_IR_SHADOW_MAX_TIERS) {
    const uint32_t idx = static_cast<uint32_t>(adopted_tier);
    v1.tier_runs[idx] += 1u;
    if (status == HEX_OK) {
      v1.tier_succeeded[idx] += 1u;
    }
  }
  return status;
}

inline bool is_pac_terminator(uint8_t subop) {
  using namespace hex::decompiler::ir;
  switch (subop) {
    case PAC_RETAA:
    case PAC_RETAB:
    case PAC_BRAA:
    case PAC_BRAB:
    // B5-001 (test_ir_shadow_v2_native): BRABZ X0 terminates just
    // like BRAAZ. BLRABZ is a call and retains its return edge.
    case PAC_BRABZ:
    case PAC_BRAAZ:
      return true;
    default:
      return false;
  }
}

inline bool is_conditional_branch(hex::decompiler::ir::DecKind kind) {
  using namespace hex::decompiler::ir;
  switch (kind) {
    case DEC_B_COND:
    case DEC_CBZ:
    case DEC_CBNZ:
    case DEC_TBZ:
    case DEC_TBNZ:
      return true;
    default:
      return false;
  }
}

inline bool is_unconditional_terminator(const hex::decompiler::ir::DecInsn& d) {
  using namespace hex::decompiler::ir;
  switch (d.kind) {
    case DEC_B:
    case DEC_B_TAIL:
    case DEC_BR:
    case DEC_RET:
    case DEC_TRAP:
      return true;
    case DEC_PAC:
      return is_pac_terminator(d.subop);
    default:
      return false;
  }
}

}  // namespace

extern "C" {

HEX_WASM_EXPORT("hex_engine_ir_shadow_stats")
HexStatus hex_engine_ir_shadow_stats(HexIrShadowStats* out) {
  if (!out) {
    return HEX_ERR_INVALID_ARG;
  }
  g_ir_shadow_stats.v1.magic = HEX_IR_SHADOW_STATS_MAGIC;
  g_ir_shadow_stats.v1.version = HEX_IR_SHADOW_STATS_VERSION;
  g_ir_shadow_stats.v1.size = static_cast<uint32_t>(sizeof(HexIrShadowStats));
  hex::mem_copy(out, &g_ir_shadow_stats.v1, sizeof(HexIrShadowStats));
  return HEX_OK;
}

HEX_WASM_EXPORT("hex_engine_ir_shadow_stats_v2")
HexStatus hex_engine_ir_shadow_stats_v2(HexIrShadowStatsV2* out) {
  if (!out) {
    return HEX_ERR_INVALID_ARG;
  }
  g_ir_shadow_stats.v2.magic = HEX_IR_SHADOW_STATS_V2_MAGIC;
  g_ir_shadow_stats.v2.version = HEX_IR_SHADOW_STATS_V2_VERSION;
  g_ir_shadow_stats.v2.size = static_cast<uint32_t>(sizeof(HexIrShadowStatsV2));
  hex::mem_copy(out, &g_ir_shadow_stats.v2, sizeof(HexIrShadowStatsV2));
  return HEX_OK;
}

HEX_WASM_EXPORT("hex_engine_ir_shadow_reset")
void hex_engine_ir_shadow_reset(void) {
  reset_shadow_stats_internal();
}

}  // extern "C"

namespace hex::decompiler::ir {

static HexStatus run_shadow_v1(
    hex::Arena& scratch,
    int32_t adopted_tier,
    const uint32_t* words,
    uint32_t word_count,
    uint64_t base_addr) {
  uint32_t covered_nodes = 0u;
  uint32_t work_used = 0u;
  {
    // Always rewind v1 scratch allocations before v2 runs (G8 isolation guarantee).
    hex::ArenaScope scratch_scope(scratch);

    if (!words || word_count == 0u) {
    return record_shadow_result(
        adopted_tier,
        HEX_ERR_INVALID_ARG,
        HEX_IR_SHADOW_REASON_INVALID_ARG,
        0u,
        0u);
  }

  if (word_count > kShadowMaxWords) {
    return record_shadow_result(
        adopted_tier,
        HEX_ERR_RESOURCE_LIMIT,
        HEX_IR_SHADOW_REASON_BUDGET_EXCEEDED,
        0u,
        0u);
  }

  const uint64_t code_bytes = static_cast<uint64_t>(word_count) * 4ULL;
  if (base_addr > UINT64_MAX - code_bytes) {
    return record_shadow_result(
        adopted_tier,
        HEX_ERR_INVALID_ARG,
        HEX_IR_SHADOW_REASON_INVALID_ARG,
        0u,
        0u);
  }

  auto consume_work = [&](uint32_t cost) -> bool {
    if (cost > kShadowMaxWorkSteps - work_used) {
      work_used = kShadowMaxWorkSteps;
      return false;
    }
    work_used += cost;
    return true;
  };

  // Phase 1: Decode all ARM64 words into scratch arena.
  DecInsn* insns = scratch.alloc<DecInsn>(word_count);
  if (!insns) {
    return record_shadow_result(
        adopted_tier,
        HEX_ERR_OOM,
        HEX_IR_SHADOW_REASON_SSA_OOM,
        0u,
        work_used);
  }

  for (uint32_t i = 0u; i < word_count; ++i) {
    if (!consume_work(1u)) {
      return record_shadow_result(
          adopted_tier,
          HEX_ERR_RESOURCE_LIMIT,
          HEX_IR_SHADOW_REASON_BUDGET_EXCEEDED,
          i,
          work_used);
    }
    const uint64_t pc = base_addr + static_cast<uint64_t>(i) * 4ULL;
    if (!decode_arm64_for_lifting(words[i], pc, base_addr, word_count, &insns[i]) ||
        insns[i].kind == DEC_INVALID) {
      return record_shadow_result(
          adopted_tier,
          HEX_ERR_UNSUPPORTED,
          HEX_IR_SHADOW_REASON_DECODE_UNSUPPORTED,
          i,
          work_used);
    }
  }

  // Phase 2: Basic-block leader discovery.
  uint8_t* is_leader = hex::arena_alloc_zeroed<uint8_t>(scratch, word_count);
  if (!is_leader) {
    return record_shadow_result(
        adopted_tier,
        HEX_ERR_OOM,
        HEX_IR_SHADOW_REASON_SSA_OOM,
        word_count,
        work_used);
  }

  is_leader[0] = 1u;
  for (uint32_t i = 0u; i < word_count; ++i) {
    if (!consume_work(1u)) {
      return record_shadow_result(
          adopted_tier,
          HEX_ERR_RESOURCE_LIMIT,
          HEX_IR_SHADOW_REASON_BUDGET_EXCEEDED,
          word_count,
          work_used);
    }
    const DecInsn& d = insns[i];
    if (d.kind == DEC_B) {
      if (d.target_idx < word_count) {
        is_leader[d.target_idx] = 1u;
      }
      if (i + 1u < word_count) {
        is_leader[i + 1u] = 1u;
      }
    } else if (is_conditional_branch(d.kind)) {
      if (d.target_idx < word_count) {
        is_leader[d.target_idx] = 1u;
      }
      if (i + 1u < word_count) {
        is_leader[i + 1u] = 1u;
      }
    } else if (is_unconditional_terminator(d)) {
      if (i + 1u < word_count) {
        is_leader[i + 1u] = 1u;
      }
    }
  }

  uint32_t num_blocks = 0u;
  for (uint32_t i = 0u; i < word_count; ++i) {
    if (is_leader[i] != 0u) {
      ++num_blocks;
    }
  }

  if (num_blocks == 0u || num_blocks > kShadowMaxBlocks) {
    return record_shadow_result(
        adopted_tier,
        HEX_ERR_RESOURCE_LIMIT,
        HEX_IR_SHADOW_REASON_CFG_LIMIT,
        word_count,
        work_used);
  }

  // Phase 3: Build compact CSR CFG arrays on scratch arena.
  uint32_t* word_to_blk = scratch.alloc<uint32_t>(word_count);
  uint32_t* blk_start = scratch.alloc<uint32_t>(num_blocks);
  uint32_t* blk_end = scratch.alloc<uint32_t>(num_blocks);
  uint32_t* succ_off = scratch.alloc<uint32_t>(num_blocks + 1u);
  int32_t* succ_dst = scratch.alloc<int32_t>(num_blocks * 2u);
  uint8_t* term_mask = hex::arena_alloc_zeroed<uint8_t>(scratch, num_blocks);

  if (!word_to_blk || !blk_start || !blk_end || !succ_off || !succ_dst || !term_mask) {
    return record_shadow_result(
        adopted_tier,
        HEX_ERR_OOM,
        HEX_IR_SHADOW_REASON_SSA_OOM,
        word_count,
        work_used);
  }

  uint32_t cur_blk = 0u;
  for (uint32_t i = 0u; i < word_count; ++i) {
    if (is_leader[i] != 0u) {
      if (cur_blk > 0u) {
        blk_end[cur_blk - 1u] = i;
      }
      blk_start[cur_blk] = i;
      ++cur_blk;
    }
    word_to_blk[i] = cur_blk - 1u;
  }
  blk_end[num_blocks - 1u] = word_count;

  uint32_t edge_cursor = 0u;
  for (uint32_t b = 0u; b < num_blocks; ++b) {
    if (!consume_work(1u)) {
      return record_shadow_result(
          adopted_tier,
          HEX_ERR_RESOURCE_LIMIT,
          HEX_IR_SHADOW_REASON_BUDGET_EXCEEDED,
          word_count,
          work_used);
    }
    succ_off[b] = edge_cursor;
    const uint32_t last_idx = blk_end[b] - 1u;
    const DecInsn& last = insns[last_idx];
    const uint32_t fallthrough_word = blk_end[b];

    int32_t s0 = -1;
    int32_t s1 = -1;
    if (last.kind == DEC_B) {
      if (last.target_idx < word_count) {
        s0 = static_cast<int32_t>(word_to_blk[last.target_idx]);
      }
    } else if (is_conditional_branch(last.kind)) {
      if (last.target_idx < word_count) {
        s0 = static_cast<int32_t>(word_to_blk[last.target_idx]);
      }
      if (fallthrough_word < word_count) {
        const int32_t ft_blk = static_cast<int32_t>(word_to_blk[fallthrough_word]);
        if (s0 < 0) {
          s0 = ft_blk;
        } else if (ft_blk != s0) {
          s1 = ft_blk;
        }
      }
    } else if (is_unconditional_terminator(last)) {
      // No internal successors.
    } else {
      if (fallthrough_word < word_count) {
        s0 = static_cast<int32_t>(word_to_blk[fallthrough_word]);
      }
    }

    if (s0 >= 0) {
      succ_dst[edge_cursor++] = s0;
      if (s1 >= 0) {
        succ_dst[edge_cursor++] = s1;
      }
    } else {
      term_mask[b] = 1u;
    }
  }
  succ_off[num_blocks] = edge_cursor;

  if (!consume_work(edge_cursor)) {
    return record_shadow_result(
        adopted_tier,
        HEX_ERR_RESOURCE_LIMIT,
        HEX_IR_SHADOW_REASON_BUDGET_EXCEEDED,
        word_count,
        work_used);
  }

  // Phase 4: Run CFG dominance / reachability analysis on scratch arena.
  HexCfgResult cfg{};
  const HexStatus cfg_st = hex_cfg_analyze_arena(
      scratch,
      num_blocks,
      succ_off,
      succ_dst,
      0,
      term_mask,
      &cfg);

  if (cfg_st != HEX_OK) {
    HexIrShadowReason reason = HEX_IR_SHADOW_REASON_INTERNAL;
    if (cfg_st == HEX_ERR_OOM) {
      reason = HEX_IR_SHADOW_REASON_SSA_OOM;
    } else if (cfg_st == HEX_ERR_RESOURCE_LIMIT) {
      reason = HEX_IR_SHADOW_REASON_CFG_LIMIT;
    } else if (cfg_st == HEX_ERR_INVALID_ARG) {
      reason = HEX_IR_SHADOW_REASON_INVALID_ARG;
    }
    return record_shadow_result(
        adopted_tier,
        cfg_st,
        reason,
        word_count,
        work_used);
  }

    // Phase 5: Deterministic IR coverage / node count accounting over reachable blocks.
    for (uint32_t b = 0u; b < num_blocks; ++b) {
      if (cfg.reachable_mask && cfg.reachable_mask[b] != 0u) {
        covered_nodes += (blk_end[b] - blk_start[b]);
      }
    }
  }

  return record_shadow_result(
      adopted_tier,
      HEX_OK,
      HEX_IR_SHADOW_REASON_OK,
      covered_nodes,
      work_used);
}

HexStatus run_ir_shadow_probe(
    hex::Arena& scratch,
    int32_t adopted_tier,
    const uint32_t* words,
    uint32_t word_count,
    uint64_t base_addr) {
  const HexStatus status = run_shadow_v1(scratch, adopted_tier, words, word_count, base_addr);
  // B5-005 (test_ir_shadow_v2_native): 0xffffffff fails v1 decode.
  // Keep valid spans in the v2 denominator after v1 releases scratch.
  if (words && word_count && word_count <= kShadowMaxWords &&
      base_addr <= UINT64_MAX - 4ULL * word_count)
    run_shadow_v2_isolated(scratch, adopted_tier, words, word_count, base_addr);
  return status;
}

}  // namespace hex::decompiler::ir
