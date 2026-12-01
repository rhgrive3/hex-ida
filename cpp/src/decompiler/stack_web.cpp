#include "hex_region_decomp.hpp"

namespace {

constexpr uint32_t kMaxAccesses = 4096u;
constexpr uint32_t kMaxSlots = 1024u;
constexpr uint32_t kMaxDefsPerSlot = 256u;

struct StackWebScratch {
  int32_t unique_offsets[kMaxSlots];
  int64_t slot_min_start[kMaxSlots];
  int64_t slot_max_end[kMaxSlots];
  uint32_t slot_uf[kMaxSlots];
  uint8_t slot_processed[kMaxSlots];
  uint8_t slot_unbounded_buf[kMaxSlots];
  uint8_t slot_has_rw[kMaxSlots];
  uint8_t slot_has_w0_addr_of[kMaxSlots];
  uint8_t slot_has_known_range[kMaxSlots];

  uint32_t group_access_idx[kMaxAccesses];

  // Candidate live-range segments for a single non-escaped single-block slot
  uint32_t seg_def_idx[kMaxDefsPerSlot + 1u];
  uint32_t seg_first_idx[kMaxDefsPerSlot + 1u];
  uint32_t seg_last_idx[kMaxDefsPerSlot + 1u];
  uint16_t seg_width[kMaxDefsPerSlot + 1u];
  uint32_t seg_type_id[kMaxDefsPerSlot + 1u];
  uint8_t seg_init_store[kMaxDefsPerSlot + 1u];
  uint8_t seg_has_signed[kMaxDefsPerSlot + 1u];
  uint8_t seg_has_unsigned[kMaxDefsPerSlot + 1u];
  uint8_t seg_has_float[kMaxDefsPerSlot + 1u];

  uint32_t uf_parent[kMaxDefsPerSlot + 1u];
  uint32_t access_seg[kMaxAccesses];
  uint32_t root_to_out_idx[kMaxDefsPerSlot + 1u];
};

StackWebScratch g_stack_scratch;

inline uint32_t uf_find(uint32_t* parent, uint32_t x) {
  while (parent[x] != x) {
    parent[x] = parent[parent[x]];
    x = parent[x];
  }
  return x;
}

inline void uf_union(uint32_t* parent, uint32_t a, uint32_t b) {
  const uint32_t ra = uf_find(parent, a);
  const uint32_t rb = uf_find(parent, b);
  if (ra != rb) {
    if (ra < rb) {
      parent[rb] = ra;
    } else {
      parent[ra] = rb;
    }
  }
}

void sort_offsets_asc(int32_t* arr, uint32_t n) {
  for (uint32_t i = 1u; i < n; ++i) {
    const int32_t key = arr[i];
    uint32_t j = i;
    while (j > 0u && arr[j - 1u] > key) {
      arr[j] = arr[j - 1u];
      --j;
    }
    arr[j] = key;
  }
}

inline bool access_less(const HexStackAccessIn& a, const HexStackAccessIn& b) {
  if (a.inst_idx != b.inst_idx) return a.inst_idx < b.inst_idx;
  const uint32_t rank_a = (a.kind == HEX_STACK_ACCESS_LOAD) ? 0u
                        : (a.kind == HEX_STACK_ACCESS_STORE) ? 1u : 2u;
  const uint32_t rank_b = (b.kind == HEX_STACK_ACCESS_LOAD) ? 0u
                        : (b.kind == HEX_STACK_ACCESS_STORE) ? 1u : 2u;
  return rank_a < rank_b;
}

void sort_slot_accesses(uint32_t* indices, uint32_t n,
                        const HexStackAccessIn* accesses) {
  for (uint32_t i = 1u; i < n; ++i) {
    const uint32_t key = indices[i];
    uint32_t j = i;
    while (j > 0u && access_less(accesses[key], accesses[indices[j - 1u]])) {
      indices[j] = indices[j - 1u];
      --j;
    }
    indices[j] = key;
  }
}

inline int64_t effective_width(uint16_t width_bytes) {
  return (width_bytes > 0u) ? static_cast<int64_t>(width_bytes) : 1ll;
}

inline bool is_scalar_width(uint16_t width_bytes) {
  return width_bytes == 1u || width_bytes == 2u || width_bytes == 4u ||
         width_bytes == 8u || width_bytes == 16u;
}

inline uint16_t encode_elem_width_bits(uint16_t w) {
  uint16_t code = 0u;
  switch (w) {
    case 1u:  code = 1u; break;
    case 2u:  code = 2u; break;
    case 4u:  code = 3u; break;
    case 8u:  code = 4u; break;
    case 16u: code = 5u; break;
    default:  code = 0u; break;
  }
  return static_cast<uint16_t>(code << HEX_STACK_WEB_ELEM_WIDTH_SHIFT);
}

}  // namespace

extern "C" {

HEX_WASM_EXPORT("hex_stack_web_split")
int32_t hex_stack_web_split(
    const HexStackAccessIn* accesses,
    uint32_t access_count,
    HexStackWebEntry* out_webs,
    uint32_t out_webs_cap,
    uint32_t* out_web_count,
    uint32_t* out_access_web_map) {
  if (out_web_count == nullptr) {
    return HEX_ERR_INVALID_ARG;
  }
  *out_web_count = 0u;
  if (access_count == 0u) {
    return HEX_OK;
  }
  if (accesses == nullptr || out_webs == nullptr) {
    return HEX_ERR_INVALID_ARG;
  }
  if (access_count > kMaxAccesses) {
    return HEX_ERR_RESOURCE_LIMIT;
  }

  StackWebScratch& s = g_stack_scratch;

  // 1. Collect unique stack offsets sorted ascending
  uint32_t unique_count = 0u;
  for (uint32_t i = 0u; i < access_count; ++i) {
    const int32_t off = accesses[i].stack_offset;
    bool found = false;
    for (uint32_t u = 0u; u < unique_count; ++u) {
      if (s.unique_offsets[u] == off) {
        found = true;
        break;
      }
    }
    if (!found) {
      if (unique_count >= kMaxSlots) {
        return HEX_ERR_RESOURCE_LIMIT;
      }
      s.unique_offsets[unique_count++] = off;
    }
  }
  sort_offsets_asc(s.unique_offsets, unique_count);

  // 2. Compute byte interval [stack_offset, stack_offset + max_width) per unique offset
  for (uint32_t u = 0u; u < unique_count; ++u) {
    const int32_t off = s.unique_offsets[u];
    s.slot_min_start[u] = static_cast<int64_t>(off);
    s.slot_max_end[u] = static_cast<int64_t>(off) + 1ll;
    s.slot_uf[u] = u;
    s.slot_processed[u] = 0u;
    s.slot_unbounded_buf[u] = 0u;
    s.slot_has_rw[u] = 0u;
    s.slot_has_w0_addr_of[u] = 0u;
    s.slot_has_known_range[u] = 0u;
  }
  for (uint32_t i = 0u; i < access_count; ++i) {
    const int32_t off = accesses[i].stack_offset;
    const int64_t end = static_cast<int64_t>(off) + effective_width(accesses[i].width_bytes);
    // Any dynamic indexed access (`sp + off + reg`), or any unknown-width range/raw escape,
    // may reach higher stack offsets v > u and must conservatively alias them.
    const bool is_unbounded_buf =
        (accesses[i].flags &
         (HEX_STACK_ACCESS_FLAG_INDEXED | HEX_STACK_ACCESS_FLAG_RETURNED_ADDR |
          HEX_STACK_ACCESS_FLAG_DYNAMIC_SP)) != 0u ||
        (accesses[i].width_bytes == 0u &&
         (accesses[i].flags &
          (HEX_STACK_ACCESS_FLAG_RANGE_BUFFER | HEX_STACK_ACCESS_FLAG_ESCAPED)) != 0u);
    const bool is_rw =
        accesses[i].kind == HEX_STACK_ACCESS_LOAD || accesses[i].kind == HEX_STACK_ACCESS_STORE;
    const bool is_w0_addr_of =
        accesses[i].kind == HEX_STACK_ACCESS_ADDR_OF && accesses[i].width_bytes == 0u;
    const bool is_known_range =
        accesses[i].width_bytes > 0u &&
        (accesses[i].flags & HEX_STACK_ACCESS_FLAG_RANGE_BUFFER) != 0u;
    for (uint32_t u = 0u; u < unique_count; ++u) {
      if (s.unique_offsets[u] == off) {
        if (end > s.slot_max_end[u]) {
          s.slot_max_end[u] = end;
        }
        if (is_unbounded_buf) {
          s.slot_unbounded_buf[u] = 1u;
        }
        if (is_rw) {
          s.slot_has_rw[u] = 1u;
        }
        if (is_w0_addr_of) {
          s.slot_has_w0_addr_of[u] = 1u;
        }
        if (is_known_range) {
          s.slot_has_known_range[u] = 1u;
        }
        break;
      }
    }
  }
  // An unknown-width ADDR_OF with zero direct scalar R/W at its base offset (e.g., `init(&s)`)
  // can alias higher struct fields v > u; mark it conservatively as unbounded.
  for (uint32_t u = 0u; u < unique_count; ++u) {
    if (s.slot_has_w0_addr_of[u] && !s.slot_has_rw[u] && !s.slot_has_known_range[u]) {
      s.slot_unbounded_buf[u] = 1u;
    }
  }

  // 3. Union distinct offsets whose byte ranges [start, end) intersect (partial overlap)
  //    or where an unbounded indexed/range/escaped buffer at offset u can reach v > u.
  for (uint32_t u = 0u; u < unique_count; ++u) {
    for (uint32_t v = u + 1u; v < unique_count; ++v) {
      if (s.slot_unbounded_buf[u] ||
          (s.slot_min_start[u] < s.slot_max_end[v] &&
           s.slot_min_start[v] < s.slot_max_end[u])) {
        uf_union(s.slot_uf, u, v);
      }
    }
  }

  uint32_t total_webs = 0u;

  // 4. Process each connected component of byte-overlapping offsets
  for (uint32_t u = 0u; u < unique_count; ++u) {
    const uint32_t comp_root = uf_find(s.slot_uf, u);
    if (s.slot_processed[comp_root]) continue;
    s.slot_processed[comp_root] = 1u;

    uint32_t comp_slot_count = 0u;
    int32_t min_slot_off = s.unique_offsets[u];
    int64_t comp_max_end = s.slot_max_end[u];
    bool comp_unbounded_buf = false;
    for (uint32_t v = u; v < unique_count; ++v) {
      if (uf_find(s.slot_uf, v) == comp_root) {
        comp_slot_count++;
        if (s.unique_offsets[v] < min_slot_off) min_slot_off = s.unique_offsets[v];
        if (s.slot_max_end[v] > comp_max_end) comp_max_end = s.slot_max_end[v];
        if (s.slot_unbounded_buf[v]) comp_unbounded_buf = true;
      }
    }
    const bool has_partial_overlap = (comp_slot_count > 1u);

    // Gather all accesses belonging to this offset component
    uint32_t n = 0u;
    bool has_addr_of = false;
    bool has_unbounded_escape = false;
    bool has_indexed = false;
    bool has_range_buffer = false;
    bool has_fp_alias = false;
    bool has_signed = false;
    bool has_unsigned = false;
    bool has_float = false;
    bool escaped = false;
    bool width_mismatch = false;
    bool multi_block = false;
    uint32_t first_block = 0u;
    bool have_block = false;
    uint16_t first_width = 0u;
    uint16_t max_width = 0u;
    uint32_t store_count = 0u;

    for (uint32_t i = 0u; i < access_count; ++i) {
      // Find offset slot index for accesses[i]
      uint32_t slot_idx = unique_count;
      for (uint32_t v = u; v < unique_count; ++v) {
        if (s.unique_offsets[v] == accesses[i].stack_offset) {
          slot_idx = v;
          break;
        }
      }
      if (slot_idx >= unique_count || uf_find(s.slot_uf, slot_idx) != comp_root) {
        continue;
      }

      s.group_access_idx[n++] = i;
      const HexStackAccessIn& acc = accesses[i];
      if (acc.kind == HEX_STACK_ACCESS_ADDR_OF) {
        has_addr_of = true;
      }
      if ((acc.flags &
           (HEX_STACK_ACCESS_FLAG_ESCAPED | HEX_STACK_ACCESS_FLAG_RETURNED_ADDR |
            HEX_STACK_ACCESS_FLAG_DYNAMIC_SP)) != 0u) {
        has_unbounded_escape = true;
      }
      if ((acc.flags & HEX_STACK_ACCESS_FLAG_INDEXED) != 0u) {
        has_indexed = true;
      }
      if ((acc.flags & HEX_STACK_ACCESS_FLAG_RANGE_BUFFER) != 0u) {
        has_range_buffer = true;
      }
      if ((acc.flags & HEX_STACK_ACCESS_FLAG_FP_ALIAS) != 0u) {
        has_fp_alias = true;
      }
      if (acc.kind == HEX_STACK_ACCESS_LOAD || acc.kind == HEX_STACK_ACCESS_STORE) {
        if ((acc.flags & HEX_STACK_ACCESS_FLAG_FLOAT) != 0u) {
          has_float = true;
        } else if ((acc.flags & HEX_STACK_ACCESS_FLAG_SIGNED) != 0u) {
          has_signed = true;
        } else if (acc.width_bytes > 0u) {
          has_unsigned = true;
        }
      }
      if (has_addr_of || has_unbounded_escape || has_indexed || has_range_buffer) {
        escaped = true;
      }
      if (acc.kind == HEX_STACK_ACCESS_STORE) {
        store_count++;
      }
      if (!have_block) {
        first_block = acc.block_id;
        have_block = true;
      } else if (acc.block_id != first_block) {
        multi_block = true;
      }
      if (acc.width_bytes > 0u) {
        if (first_width == 0u) {
          first_width = acc.width_bytes;
        } else if (acc.width_bytes != first_width) {
          width_mismatch = true;
        }
        if (acc.width_bytes > max_width) {
          max_width = acc.width_bytes;
        }
      }
    }

    sort_slot_accesses(s.group_access_idx, n, accesses);

    // Fail-closed pinning:
    // - cross-offset partial overlap (also propagates escaped across overlapping offsets)
    // - cross-block accesses (prevents diamond-with-load & loop backedge mis-splits)
    // - escaped / address-taken slots
    // - width mismatch or >128 stores
    if (has_partial_overlap || multi_block || escaped || width_mismatch ||
        store_count > kMaxDefsPerSlot) {
      if (total_webs >= out_webs_cap) {
        return HEX_ERR_RESOURCE_LIMIT;
      }
      uint32_t def_idx = accesses[s.group_access_idx[0]].inst_idx;
      bool found_store = false;
      bool found_addr_of = false;
      uint32_t addr_of_idx = def_idx;
      uint32_t first_idx = accesses[s.group_access_idx[0]].inst_idx;
      uint32_t last_idx = first_idx;
      uint32_t voted_type = 0u;

      for (uint32_t k = 0u; k < n; ++k) {
        const HexStackAccessIn& acc = accesses[s.group_access_idx[k]];
        if (!found_store && acc.kind == HEX_STACK_ACCESS_STORE) {
          def_idx = acc.inst_idx;
          found_store = true;
        }
        if (!found_addr_of && acc.kind == HEX_STACK_ACCESS_ADDR_OF) {
          addr_of_idx = acc.inst_idx;
          found_addr_of = true;
        }
        if (acc.inst_idx < first_idx) first_idx = acc.inst_idx;
        if (acc.inst_idx > last_idx) last_idx = acc.inst_idx;
        if (voted_type == 0u && acc.type_id != 0u) {
          voted_type = acc.type_id;
        }
        if (out_access_web_map != nullptr) {
          out_access_web_map[s.group_access_idx[k]] = total_webs;
        }
      }
      if (!found_store && found_addr_of) {
        def_idx = addr_of_idx;
      }

      const int64_t span_bytes = comp_max_end - static_cast<int64_t>(min_slot_off);
      const uint16_t out_width = has_partial_overlap
          ? static_cast<uint16_t>(span_bytes > 0xFFFFll ? 0xFFFFu : span_bytes)
          : max_width;

      // Classify non-overlapping, constant-offset, uniform-scalar-width address-taken
      // slots (e.g., `&v1`, `&counter`, `&tid` passed to a call with no indexed or
      // range-buffer arithmetic) as individual BYREF scalars rather than stack_buf arrays.
      const bool is_byref_scalar =
          has_addr_of &&
          !has_partial_overlap &&
          !width_mismatch &&
          !has_indexed &&
          !has_range_buffer &&
          !has_unbounded_escape &&
          is_scalar_width(max_width);
      const bool is_array_buffer =
          has_indexed ||
          has_range_buffer ||
          (escaped && !is_byref_scalar);

      // For bounded non-scalar/array buffer components (e.g. `int arr[12]`, `int fds[2]`,
      // `char buf[32]`, or bounded local structs), check if all direct LOAD/STORE accesses
      // share a single aligned scalar element width so emitters can promote to a typed
      // local array (`uint32_t arr_8[12] = {0};`) instead of raw `__hex_stack_frame`.
      bool is_typed_array = false;
      bool is_struct_local = false;
      uint16_t typed_elem_w = 0u;
      if ((is_array_buffer || has_partial_overlap || width_mismatch) &&
          !comp_unbounded_buf && !has_unbounded_escape &&
          span_bytes > 0ll && span_bytes <= 0xFFFFll && out_width > 0u) {
        uint16_t direct_w = 0u;
        bool direct_uniform = true;
        bool has_direct_rw = false;
        for (uint32_t k = 0u; k < n; ++k) {
          const HexStackAccessIn& acc = accesses[s.group_access_idx[k]];
          if (acc.kind == HEX_STACK_ACCESS_LOAD || acc.kind == HEX_STACK_ACCESS_STORE) {
            has_direct_rw = true;
            if (!is_scalar_width(acc.width_bytes)) {
              direct_uniform = false;
              break;
            }
            if (direct_w == 0u) {
              direct_w = acc.width_bytes;
            } else if (acc.width_bytes != direct_w) {
              direct_uniform = false;
              break;
            }
          }
        }
        if (has_direct_rw && direct_uniform && direct_w > 0u) {
          bool all_aligned = ((static_cast<int64_t>(out_width) % static_cast<int64_t>(direct_w)) == 0ll) &&
                             (out_width >= direct_w);
          for (uint32_t k = 0u; k < n && all_aligned; ++k) {
            const int64_t rel =
                static_cast<int64_t>(accesses[s.group_access_idx[k]].stack_offset) -
                static_cast<int64_t>(min_slot_off);
            if (rel < 0ll || (rel % static_cast<int64_t>(direct_w)) != 0ll) {
              all_aligned = false;
            }
          }
          if (all_aligned) {
            is_typed_array = true;
            typed_elem_w = direct_w;
          } else {
            is_struct_local = true;
          }
        } else if (!has_direct_rw && has_range_buffer && out_width > 0u) {
          // Bounded byte buffer with only range calls (e.g. `read(fd, buf, 32)`): uint8_t[N]
          is_typed_array = true;
          typed_elem_w = 1u;
        } else if (has_direct_rw && !direct_uniform) {
          // Bounded multi-width local aggregate (e.g. `struct { int a; uint64_t b; }`)
          is_struct_local = true;
        }
      }

      uint16_t wflags = HEX_STACK_WEB_FLAG_NONE;
      if (escaped) wflags |= HEX_STACK_WEB_FLAG_ESCAPED;
      if (is_byref_scalar) wflags |= HEX_STACK_WEB_FLAG_BYREF_SCALAR;
      if (is_array_buffer) wflags |= HEX_STACK_WEB_FLAG_ARRAY_BUFFER;
      if (has_fp_alias && (is_byref_scalar || is_typed_array || !is_array_buffer)) {
        wflags |= HEX_STACK_WEB_FLAG_FP_ALIAS_PROMOTED;
      }
      if (is_typed_array) {
        wflags |= HEX_STACK_WEB_FLAG_TYPED_ARRAY | encode_elem_width_bits(typed_elem_w);
      } else if (is_struct_local) {
        wflags |= HEX_STACK_WEB_FLAG_STRUCT_LOCAL;
      }
      if (width_mismatch) wflags |= HEX_STACK_WEB_FLAG_WIDTH_MISMATCH;
      if (store_count > 1u) wflags |= HEX_STACK_WEB_FLAG_MULTI_DEF;
      if (multi_block) {
        wflags |= HEX_STACK_WEB_FLAG_MERGED_OVERLAP | HEX_STACK_WEB_FLAG_CROSS_BLOCK;
      }
      if (has_partial_overlap) {
        wflags |= HEX_STACK_WEB_FLAG_MERGED_OVERLAP | HEX_STACK_WEB_FLAG_PARTIAL_OVERLAP;
      }
      if (store_count > kMaxDefsPerSlot) {
        wflags |= HEX_STACK_WEB_FLAG_MERGED_OVERLAP;
      }

      HexStackWebEntry& out = out_webs[total_webs++];
      out.stack_offset = min_slot_off;
      out.web_id = 0u;
      out.def_idx = def_idx;
      out.first_use_idx = first_idx;
      out.last_use_idx = last_idx;
      out.width_bytes = out_width;
      out.flags = wflags;
      if (voted_type == 0u) {
        if (has_float && !has_signed && !has_unsigned) {
          if (out_width == 4u) voted_type = HEX_STACK_TYPE_HINT_FLOAT;
          else if (out_width == 8u) voted_type = HEX_STACK_TYPE_HINT_DOUBLE;
        } else if (has_signed && !has_unsigned && !has_float) {
          voted_type = HEX_STACK_TYPE_HINT_SIGNED;
        }
      }
      out.type_id = voted_type;
      out.reserved_ = 0u;
      continue;
    }

    // Single-block, non-escaped, uniform-width slot: partition into disjoint live ranges
    uint32_t seg_count = 0u;
    uint32_t cur_seg = 0xFFFFFFFFu;

    for (uint32_t k = 0u; k < n; ++k) {
      const HexStackAccessIn& acc = accesses[s.group_access_idx[k]];
      const bool acc_float = (acc.flags & HEX_STACK_ACCESS_FLAG_FLOAT) != 0u;
      const bool acc_signed = !acc_float && (acc.flags & HEX_STACK_ACCESS_FLAG_SIGNED) != 0u;
      const bool acc_unsigned = !acc_float && !acc_signed && acc.width_bytes > 0u;
      if (acc.kind == HEX_STACK_ACCESS_STORE) {
        cur_seg = seg_count++;
        s.seg_def_idx[cur_seg] = acc.inst_idx;
        s.seg_first_idx[cur_seg] = acc.inst_idx;
        s.seg_last_idx[cur_seg] = acc.inst_idx;
        s.seg_width[cur_seg] = acc.width_bytes;
        s.seg_type_id[cur_seg] = acc.type_id;
        s.seg_init_store[cur_seg] = 1u;
        s.seg_has_signed[cur_seg] = acc_signed ? 1u : 0u;
        s.seg_has_unsigned[cur_seg] = acc_unsigned ? 1u : 0u;
        s.seg_has_float[cur_seg] = acc_float ? 1u : 0u;
        s.uf_parent[cur_seg] = cur_seg;
        s.access_seg[k] = cur_seg;
      } else {
        if (cur_seg == 0xFFFFFFFFu) {
          cur_seg = seg_count++;
          s.seg_def_idx[cur_seg] = acc.inst_idx;
          s.seg_first_idx[cur_seg] = acc.inst_idx;
          s.seg_last_idx[cur_seg] = acc.inst_idx;
          s.seg_width[cur_seg] = acc.width_bytes;
          s.seg_type_id[cur_seg] = acc.type_id;
          s.seg_init_store[cur_seg] = 0u;
          s.seg_has_signed[cur_seg] = acc_signed ? 1u : 0u;
          s.seg_has_unsigned[cur_seg] = acc_unsigned ? 1u : 0u;
          s.seg_has_float[cur_seg] = acc_float ? 1u : 0u;
          s.uf_parent[cur_seg] = cur_seg;
          s.access_seg[k] = cur_seg;
        } else {
          if (acc.inst_idx > s.seg_last_idx[cur_seg]) {
            s.seg_last_idx[cur_seg] = acc.inst_idx;
          }
          if (s.seg_type_id[cur_seg] == 0u && acc.type_id != 0u) {
            s.seg_type_id[cur_seg] = acc.type_id;
          }
          if (acc_signed) s.seg_has_signed[cur_seg] = 1u;
          if (acc_unsigned) s.seg_has_unsigned[cur_seg] = 1u;
          if (acc_float) s.seg_has_float[cur_seg] = 1u;
          s.access_seg[k] = cur_seg;
        }
      }
    }

    // Merge any segments whose [first, last] intervals overlap
    for (uint32_t i = 0u; i < seg_count; ++i) {
      for (uint32_t j = i + 1u; j < seg_count; ++j) {
        if (s.seg_first_idx[i] <= s.seg_last_idx[j] &&
            s.seg_first_idx[j] <= s.seg_last_idx[i]) {
          uf_union(s.uf_parent, i, j);
        }
      }
    }

    for (uint32_t i = 0u; i < seg_count; ++i) {
      s.root_to_out_idx[i] = 0xFFFFFFFFu;
    }

    uint32_t local_web_id = 0u;
    for (uint32_t i = 0u; i < seg_count; ++i) {
      const uint32_t r = uf_find(s.uf_parent, i);
      if (s.root_to_out_idx[r] == 0xFFFFFFFFu) {
        if (total_webs >= out_webs_cap) {
          return HEX_ERR_RESOURCE_LIMIT;
        }
        const uint32_t out_i = total_webs++;
        s.root_to_out_idx[r] = out_i;

        HexStackWebEntry& out = out_webs[out_i];
        out.stack_offset = min_slot_off;
        out.web_id = local_web_id++;
        out.def_idx = s.seg_def_idx[i];
        out.first_use_idx = s.seg_first_idx[i];
        out.last_use_idx = s.seg_last_idx[i];
        out.width_bytes = s.seg_width[i];
        out.flags = s.seg_init_store[i] ? HEX_STACK_WEB_FLAG_INIT_STORE : HEX_STACK_WEB_FLAG_NONE;
        if (has_fp_alias) out.flags |= HEX_STACK_WEB_FLAG_FP_ALIAS_PROMOTED;
        uint32_t seg_tid = s.seg_type_id[i];
        if (seg_tid == 0u) {
          if (s.seg_has_float[i] && !s.seg_has_signed[i] && !s.seg_has_unsigned[i]) {
            if (s.seg_width[i] == 4u) seg_tid = HEX_STACK_TYPE_HINT_FLOAT;
            else if (s.seg_width[i] == 8u) seg_tid = HEX_STACK_TYPE_HINT_DOUBLE;
          } else if (s.seg_has_signed[i] && !s.seg_has_unsigned[i] && !s.seg_has_float[i]) {
            seg_tid = HEX_STACK_TYPE_HINT_SIGNED;
          }
        }
        out.type_id = seg_tid;
        out.reserved_ = 0u;
      } else {
        HexStackWebEntry& out = out_webs[s.root_to_out_idx[r]];
        if (s.seg_first_idx[i] < out.first_use_idx) {
          out.first_use_idx = s.seg_first_idx[i];
        }
        if (s.seg_last_idx[i] > out.last_use_idx) {
          out.last_use_idx = s.seg_last_idx[i];
        }
        if (out.type_id == 0u && s.seg_type_id[i] != 0u) {
          out.type_id = s.seg_type_id[i];
        }
        out.flags |= HEX_STACK_WEB_FLAG_MERGED_OVERLAP | HEX_STACK_WEB_FLAG_MULTI_DEF;
        if (!s.seg_init_store[i]) out.flags &= static_cast<uint16_t>(~HEX_STACK_WEB_FLAG_INIT_STORE);
      }
    }

    if (out_access_web_map != nullptr) {
      for (uint32_t k = 0u; k < n; ++k) {
        const uint32_t r = uf_find(s.uf_parent, s.access_seg[k]);
        out_access_web_map[s.group_access_idx[k]] = s.root_to_out_idx[r];
      }
    }
  }

  *out_web_count = total_webs;
  return HEX_OK;
}

}  // extern "C"
