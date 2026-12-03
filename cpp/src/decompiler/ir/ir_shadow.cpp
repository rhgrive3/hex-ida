#include "decompiler/ir/ir_shadow.hpp"

#include "cfg/cfg_engine.hpp"
#include "decompiler/ir/arm64_decode.hpp"
#include "hex_core/types.hpp"

namespace {

HexIrShadowStats g_ir_shadow_stats = {
    HEX_IR_SHADOW_STATS_MAGIC,
    HEX_IR_SHADOW_STATS_VERSION,
    static_cast<uint32_t>(sizeof(HexIrShadowStats)),
    0u,
    0u,
    0u,
    static_cast<int32_t>(HEX_OK),
    static_cast<uint32_t>(HEX_IR_SHADOW_REASON_OK),
    0u,
    0u,
    {0u},
    {0u},
};

void reset_shadow_stats_internal() {
  hex::mem_set(&g_ir_shadow_stats, 0, sizeof(g_ir_shadow_stats));
  g_ir_shadow_stats.magic = HEX_IR_SHADOW_STATS_MAGIC;
  g_ir_shadow_stats.version = HEX_IR_SHADOW_STATS_VERSION;
  g_ir_shadow_stats.size = static_cast<uint32_t>(sizeof(HexIrShadowStats));
  g_ir_shadow_stats.last_status = static_cast<int32_t>(HEX_OK);
  g_ir_shadow_stats.last_reason = static_cast<uint32_t>(HEX_IR_SHADOW_REASON_OK);
}

HexStatus record_shadow_result(
    int32_t adopted_tier,
    HexStatus status,
    HexIrShadowReason reason,
    uint32_t node_count,
    uint32_t work_used) {
  g_ir_shadow_stats.magic = HEX_IR_SHADOW_STATS_MAGIC;
  g_ir_shadow_stats.version = HEX_IR_SHADOW_STATS_VERSION;
  g_ir_shadow_stats.size = static_cast<uint32_t>(sizeof(HexIrShadowStats));
  g_ir_shadow_stats.total_runs += 1u;
  if (status == HEX_OK) {
    g_ir_shadow_stats.succeeded += 1u;
  } else {
    g_ir_shadow_stats.failed += 1u;
  }
  g_ir_shadow_stats.last_status = static_cast<int32_t>(status);
  g_ir_shadow_stats.last_reason = static_cast<uint32_t>(reason);
  g_ir_shadow_stats.last_node_count = node_count;
  g_ir_shadow_stats.last_work_used = work_used;

  if (adopted_tier >= 0 &&
      static_cast<uint32_t>(adopted_tier) < HEX_IR_SHADOW_MAX_TIERS) {
    const uint32_t idx = static_cast<uint32_t>(adopted_tier);
    g_ir_shadow_stats.tier_runs[idx] += 1u;
    if (status == HEX_OK) {
      g_ir_shadow_stats.tier_succeeded[idx] += 1u;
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
  g_ir_shadow_stats.magic = HEX_IR_SHADOW_STATS_MAGIC;
  g_ir_shadow_stats.version = HEX_IR_SHADOW_STATS_VERSION;
  g_ir_shadow_stats.size = static_cast<uint32_t>(sizeof(HexIrShadowStats));
  hex::mem_copy(out, &g_ir_shadow_stats, sizeof(HexIrShadowStats));
  return HEX_OK;
}

HEX_WASM_EXPORT("hex_engine_ir_shadow_reset")
void hex_engine_ir_shadow_reset(void) {
  reset_shadow_stats_internal();
}

}  // extern "C"

namespace hex::decompiler::ir {

HexStatus run_ir_shadow_probe(
    hex::Arena& scratch,
    int32_t adopted_tier,
    const uint32_t* words,
    uint32_t word_count,
    uint64_t base_addr) {
  // Always rewind scratch on every return path (G8 isolation guarantee).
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

  uint32_t work_used = 0u;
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
    if (!decode_arm64_word(words[i], pc, base_addr, word_count, &insns[i]) ||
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
  uint32_t covered_nodes = 0u;
  for (uint32_t b = 0u; b < num_blocks; ++b) {
    if (cfg.reachable_mask && cfg.reachable_mask[b] != 0u) {
      covered_nodes += (blk_end[b] - blk_start[b]);
    }
  }

  return record_shadow_result(
      adopted_tier,
      HEX_OK,
      HEX_IR_SHADOW_REASON_OK,
      covered_nodes,
      work_used);
}

}  // namespace hex::decompiler::ir
