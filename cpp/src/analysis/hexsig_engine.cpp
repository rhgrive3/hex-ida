#include "hex_hexsig.hpp"
#include "hex_type_system.hpp"
#include "hex_core/types.hpp"
#include "arm64_insn_bits.hpp"

namespace {

constexpr uint32_t kMaxPackBytes = 224u * 1024u;  // Slot 4 budget (224 KiB)
constexpr uint32_t kMaxIndexEntries = 4096u;      // 64 KiB static BSS index
constexpr uint32_t kMaxBatchReqs = 256u;
constexpr uint32_t kMaxStructInsns = 4096u;
constexpr uint32_t kMaxRodataVasPerFn = 64u;
constexpr uint32_t kFnv32Offset = 0x811C9DC5u;
constexpr uint32_t kFnv32Prime = 0x01000193u;
constexpr uint64_t kFnv64Offset = 0xCBF29CE484222325ULL;
constexpr uint64_t kFnv64Prime = 0x100000001B3ULL;
constexpr uint16_t kMinAmbiguityMargin = 40u;
constexpr uint32_t kDefaultArm64MaxLandingPadSkip = 2u;

struct MountedHsigPack {
  bool mounted;
  const uint8_t* pack_ptr;
  uint32_t pack_len;
  uint32_t arena_generation;
  uint16_t arch_mask;
  uint32_t entry_count;
  uint32_t entries_off;
  uint32_t str_pool_off;
  uint32_t str_pool_len;
};

struct HsigIndexEntry {
  uint64_t hash64;
  uint32_t entry_idx;
  uint8_t prologue_len;
  uint8_t pad[3];
};

static_assert(sizeof(HsigIndexEntry) == 16, "HsigIndexEntry must be 16 bytes");

struct HsigLenSpan {
  uint32_t begin;
  uint32_t end;
  uint8_t prologue_len;
  uint8_t pad[3];
};

MountedHsigPack g_pack{false, nullptr, 0u, 0u, 0u, 0u, 0u, 0u, 0u};
HsigIndexEntry g_index[kMaxIndexEntries];
uint32_t g_index_count = 0u;
HsigLenSpan g_len_spans[32];
uint32_t g_len_span_count = 0u;
uint32_t g_masked_indices[kMaxIndexEntries];
uint32_t g_masked_count = 0u;
bool g_index_complete = false;

inline bool index_entry_less(const HsigIndexEntry& a, const HsigIndexEntry& b) {
  // Primary: prologue_len DESC, Secondary: hash64 ASC, Tertiary: entry_idx ASC
  if (a.prologue_len != b.prologue_len) return a.prologue_len > b.prologue_len;
  if (a.hash64 != b.hash64) return a.hash64 < b.hash64;
  return a.entry_idx < b.entry_idx;
}

inline void heapsort_index(HsigIndexEntry* arr, uint32_t n) {
  if (n < 2u) return;
  // Non-recursive in-place Heapsort: O(N log N) worst-case, 0 extra memory, 0 recursion.
  auto sift_down = [&](uint32_t start, uint32_t end) {
    uint32_t root = start;
    while (root * 2u + 1u < end) {
      uint32_t child = root * 2u + 1u;
      if (child + 1u < end && index_entry_less(arr[child], arr[child + 1u])) {
        child += 1u;
      }
      if (index_entry_less(arr[root], arr[child])) {
        const HsigIndexEntry tmp = arr[root];
        arr[root] = arr[child];
        arr[child] = tmp;
        root = child;
      } else {
        break;
      }
    }
  };

  for (uint32_t i = n / 2u; i > 0u; --i) {
    sift_down(i - 1u, n);
  }
  for (uint32_t end = n; end > 1u; --end) {
    const HsigIndexEntry tmp = arr[0];
    arr[0] = arr[end - 1u];
    arr[end - 1u] = tmp;
    sift_down(0u, end - 1u);
  }
}

bool is_pack_live() {
  if (!g_pack.mounted || g_pack.pack_ptr == nullptr) return false;
  HexTypeArenaSlotInfo info = {};
  if (hex_type_arena_slot_info(HEX_ARENA_SLOT_HSIG1, &info) != HEX_OK) {
    g_pack.mounted = false;
    g_pack.pack_ptr = nullptr;
    g_index_count = 0u;
    g_len_span_count = 0u;
    g_masked_count = 0u;
    g_index_complete = false;
    return false;
  }
  if ((info.flags & HEX_ARENA_FLAG_MOUNTED) == 0u ||
      info.generation != g_pack.arena_generation ||
      info.used < g_pack.pack_len) {
    g_pack.mounted = false;
    g_pack.pack_ptr = nullptr;
    g_index_count = 0u;
    g_len_span_count = 0u;
    g_masked_count = 0u;
    g_index_complete = false;
    return false;
  }
  return true;
}

inline uint16_t read_u16_le(const uint8_t* p, uint32_t off) {
  return static_cast<uint16_t>(p[off]) |
         static_cast<uint16_t>(static_cast<uint16_t>(p[off + 1u]) << 8);
}

inline uint32_t read_u32_le(const uint8_t* p, uint32_t off) {
  return static_cast<uint32_t>(p[off]) |
         (static_cast<uint32_t>(p[off + 1u]) << 8) |
         (static_cast<uint32_t>(p[off + 2u]) << 16) |
         (static_cast<uint32_t>(p[off + 3u]) << 24);
}

inline uint64_t read_u64_le(const uint8_t* p, uint32_t off) {
  return static_cast<uint64_t>(read_u32_le(p, off)) |
         (static_cast<uint64_t>(read_u32_le(p, off + 4u)) << 32);
}

inline void write_u32_le(uint8_t* p, uint32_t off, uint32_t v) {
  p[off + 0u] = static_cast<uint8_t>(v & 0xFFu);
  p[off + 1u] = static_cast<uint8_t>((v >> 8) & 0xFFu);
  p[off + 2u] = static_cast<uint8_t>((v >> 16) & 0xFFu);
  p[off + 3u] = static_cast<uint8_t>((v >> 24) & 0xFFu);
}

inline uint32_t fnv1a_32_pack(const uint8_t* p, uint32_t len) {
  uint32_t h = kFnv32Offset;
  for (uint32_t i = 0u; i < len; ++i) {
    // Zero out header checksum field at +0x1C..+0x1F
    const uint8_t b = (i >= 0x1Cu && i < 0x20u) ? 0u : p[i];
    h ^= static_cast<uint32_t>(b);
    h *= kFnv32Prime;
  }
  return h;
}

inline uint64_t fnv1a_64(const uint8_t* p, uint32_t len) {
  uint64_t h = kFnv64Offset;
  for (uint32_t i = 0u; i < len; ++i) {
    h ^= static_cast<uint64_t>(p[i]);
    h *= kFnv64Prime;
  }
  return h;
}

inline uint16_t crc16_ccitt_update(uint16_t crc, const uint8_t* p, uint32_t len) {
  for (uint32_t i = 0u; i < len; ++i) {
    crc ^= static_cast<uint16_t>(static_cast<uint16_t>(p[i]) << 8);
    for (uint32_t bit = 0u; bit < 8u; ++bit) {
      if ((crc & 0x8000u) != 0u) {
        crc = static_cast<uint16_t>((crc << 1) ^ 0x1021u);
      } else {
        crc = static_cast<uint16_t>(crc << 1);
      }
    }
  }
  return crc;
}

inline uint8_t popcnt8(uint8_t v) {
  uint8_t c = 0u;
  while (v != 0u) {
    v = static_cast<uint8_t>(v & (v - 1u));
    ++c;
  }
  return c;
}

inline bool equal_pool_names(
    const uint8_t* str_pool,
    uint32_t str_pool_len,
    uint32_t off_a,
    uint16_t len_a,
    uint32_t off_b,
    uint16_t len_b) {
  if (len_a != len_b) return false;
  if (off_a == off_b) return true;
  if (off_a > str_pool_len || len_a > str_pool_len - off_a) return false;
  if (off_b > str_pool_len || len_b > str_pool_len - off_b) return false;
  for (uint16_t i = 0u; i < len_a; ++i) {
    if (str_pool[off_a + i] != str_pool[off_b + i]) return false;
  }
  return true;
}

inline bool is_arm64_landing_pad(uint32_t w) {
  return w == 0xD503201Fu ||  // nop
         w == 0xD503241Fu ||  // bti
         w == 0xD503245Fu ||  // bti c
         w == 0xD503249Fu ||  // bti j
         w == 0xD50324DFu ||  // bti jc
         w == 0xD503233Fu ||  // paciasp
         w == 0xD503237Fu;    // pacibsp
}

// Legacy ARM64 normalization (bit-for-bit parity with js/targets/architecture/arm64/hexsig-norm.js)
inline uint32_t normalize_arm64_slice_legacy(
    const uint8_t* code_ptr,
    uint32_t code_len,
    uint8_t* out_norm,
    uint8_t* out_mask,
    uint32_t max_bytes) {
  const uint32_t avail = code_len & ~3u;
  const uint32_t norm_len = avail < max_bytes ? avail : max_bytes;
  uint32_t adrp_reg_mask = 0u;

  for (uint32_t off = 0u; off < norm_len; off += 4u) {
    const uint32_t w = read_u32_le(code_ptr, off);
    uint32_t mask = 0xFFFFFFFFu;

    if ((w & 0x1F000000u) == 0x10000000u) {
      // ADR / ADRP: mask immlo[30:29] and immhi[23:5]
      mask = 0x9F00001Fu;
      const uint8_t rd = static_cast<uint8_t>(w & 31u);
      if (rd < 31u) adrp_reg_mask |= (1u << rd);
    } else if ((w & 0x7C000000u) == 0x14000000u) {
      // B / BL: mask imm26[25:0]; BL clobbers caller-saved x0..x18 and x30
      mask = 0xFC000000u;
      if ((w & 0x80000000u) != 0u) {
        adrp_reg_mask &= ~0x4007FFFFu;
      }
    } else if ((w & 0xFFFFFC1Fu) == 0xD63F0000u) {
      // BLR Xn: indirect call clobbers caller-saved x0..x18 and x30
      adrp_reg_mask &= ~0x4007FFFFu;
    } else if ((w & 0xFF000010u) == 0x54000000u) {
      // B.cond: mask imm19[23:5]
      mask = 0xFF00001Fu;
    } else if ((w & 0x7E000000u) == 0x34000000u) {
      // CBZ / CBNZ: mask imm19[23:5]
      mask = 0xFF00001Fu;
    } else if ((w & 0x7E000000u) == 0x36000000u) {
      // TBZ / TBNZ: mask imm14[18:5]
      mask = 0xFFF8001Fu;
    } else if ((w & 0x3B000000u) == 0x18000000u) {
      // LDR (literal) / LDRSW (literal) / PRFM (literal): mask imm19[23:5]
      mask = 0xFF00001Fu;
      const bool is_fp = (w & 0x04000000u) != 0u;
      const bool is_prfm = (!is_fp && ((w >> 30) == 3u));
      if (!is_fp && !is_prfm) {
        const uint8_t rt = static_cast<uint8_t>(w & 31u);
        if (rt < 31u) adrp_reg_mask &= ~(1u << rt);
      }
    } else if ((w & 0x7F800000u) == 0x11000000u) {
      // ADD (immediate): if Rn came from ADRP, mask page-offset sh + imm12[22:10]
      const uint8_t rn = static_cast<uint8_t>((w >> 5) & 31u);
      const uint8_t rd = static_cast<uint8_t>(w & 31u);
      if (rn < 31u && ((adrp_reg_mask & (1u << rn)) != 0u)) {
        mask = 0xFF8003FFu;
      }
      if (rd < 31u) adrp_reg_mask &= ~(1u << rd);
    } else if ((w & 0x3B000000u) == 0x39000000u) {
      // LDR/LDRSW/STR (unsigned imm): if Rn came from ADRP, mask page-offset imm12[21:10]
      const uint8_t rn = static_cast<uint8_t>((w >> 5) & 31u);
      const uint8_t rt = static_cast<uint8_t>(w & 31u);
      if (rn < 31u && ((adrp_reg_mask & (1u << rn)) != 0u)) {
        mask = 0xFFC003FFu;
      }
      const uint32_t opc = (w >> 22) & 3u;
      const bool is_fp = (w & 0x04000000u) != 0u;
      const bool is_prfm = (!is_fp && ((w >> 30) == 3u) && (opc == 2u));
      if (!is_fp && !is_prfm && opc != 0u && rt < 31u) {
        adrp_reg_mask &= ~(1u << rt);
      }
    } else if ((w & 0x3A000000u) == 0x28000000u) {
      // LDP / STP / LDNP / STNP: only GPR loads overwrite Rt/Rt2; writeback updates Rn
      const bool is_fp = (w & 0x04000000u) != 0u;
      const bool is_load = (w & 0x00400000u) != 0u;
      if (!is_fp && is_load) {
        const uint8_t rt = static_cast<uint8_t>(w & 31u);
        const uint8_t rt2 = static_cast<uint8_t>((w >> 10) & 31u);
        if (rt < 31u) adrp_reg_mask &= ~(1u << rt);
        if (rt2 < 31u) adrp_reg_mask &= ~(1u << rt2);
      }
      const uint32_t wb_mode = (w >> 23) & 3u;
      if (wb_mode == 1u || wb_mode == 3u) {
        const uint8_t rn = static_cast<uint8_t>((w >> 5) & 31u);
        if (rn < 31u) adrp_reg_mask &= ~(1u << rn);
      }
    } else if ((w & 0x3B000000u) == 0x38000000u) {
      // Unscaled / pre- / post-index / reg-offset LDR/STR: only GPR loads overwrite Rt
      const uint32_t opc = (w >> 22) & 3u;
      const bool is_fp = (w & 0x04000000u) != 0u;
      const bool is_prfm = (!is_fp && ((w >> 30) == 3u) && (opc == 2u));
      if (!is_fp && !is_prfm && opc != 0u) {
        const uint8_t rt = static_cast<uint8_t>(w & 31u);
        if (rt < 31u) adrp_reg_mask &= ~(1u << rt);
      }
    } else {
      const uint8_t rd = static_cast<uint8_t>(w & 31u);
      if (rd < 31u) adrp_reg_mask &= ~(1u << rd);
    }

    write_u32_le(out_norm, off, w & mask);
    write_u32_le(out_mask, off, mask);
  }

  for (uint32_t i = norm_len; i < max_bytes; ++i) {
    out_norm[i] = 0u;
    out_mask[i] = 0u;
  }
  return norm_len;
}

// Cross-toolchain ARM64 normalization (exact match with glibc-arm64*.hsig1.gz builder)
inline uint32_t normalize_arm64_slice_cross_toolchain(
    const uint8_t* code_ptr,
    uint32_t code_len,
    uint8_t* out_norm,
    uint8_t* out_mask,
    uint32_t max_bytes) {
  const uint32_t avail = code_len & ~3u;
  const uint32_t norm_len = avail < max_bytes ? avail : max_bytes;
  uint32_t adrp_reg_mask = 0u;

  for (uint32_t off = 0u; off < norm_len; off += 4u) {
    const uint32_t w = read_u32_le(code_ptr, off);
    uint32_t mask = 0xFFFFFFFFu;

    if ((w & 0x9F000000u) == 0x90000000u) {
      // ADRP: mask immlo[30:29] and immhi[23:5], set adrp_reg_mask[rd]
      mask = 0x9F00001Fu;
      const uint8_t rd = static_cast<uint8_t>(w & 31u);
      if (rd < 31u) adrp_reg_mask |= (1u << rd);
    } else if ((w & 0x9F000000u) == 0x10000000u) {
      // ADR: mask immlo/immhi, clear adrp_reg_mask[rd]
      mask = 0x9F00001Fu;
      const uint8_t rd = static_cast<uint8_t>(w & 31u);
      if (rd < 31u) adrp_reg_mask &= ~(1u << rd);
    } else if ((w & 0x7C000000u) == 0x14000000u) {
      // B / BL: mask imm26[25:0]; BL clobbers caller-saved x0..x18 and x30
      mask = 0xFC000000u;
      if ((w & 0x80000000u) != 0u) {
        adrp_reg_mask &= ~0x4007FFFFu;
      }
    } else if ((w & 0xFFFFFC1Fu) == 0xD63F0000u) {
      // BLR Xn: indirect call clobbers caller-saved x0..x18 and x30
      adrp_reg_mask &= ~0x4007FFFFu;
    } else if ((w & 0xFF000010u) == 0x54000000u) {
      // B.cond: mask imm19[23:5]
      mask = 0xFF00001Fu;
    } else if ((w & 0x7E000000u) == 0x34000000u) {
      // CBZ / CBNZ: mask imm19[23:5]
      mask = 0xFF00001Fu;
    } else if ((w & 0x7E000000u) == 0x36000000u) {
      // TBZ / TBNZ: mask imm14[18:5]
      mask = 0xFFF8001Fu;
    } else if ((w & 0x3B000000u) == 0x18000000u) {
      // LDR (literal) / LDRSW (literal) / PRFM (literal): mask imm19[23:5], clear rd
      mask = 0xFF00001Fu;
      const bool is_fp = (w & 0x04000000u) != 0u;
      const bool is_prfm = (!is_fp && ((w >> 30) == 3u));
      if (!is_fp && !is_prfm) {
        const uint8_t rd = static_cast<uint8_t>(w & 31u);
        if (rd < 31u) adrp_reg_mask &= ~(1u << rd);
      }
    } else if ((w & 0x1F800000u) == 0x11000000u) {
      // ADD / SUB (immediate): if Rn came from ADRP, mask sh + imm12[22:10]
      const uint8_t rn = static_cast<uint8_t>((w >> 5) & 31u);
      const uint8_t rd = static_cast<uint8_t>(w & 31u);
      if (rn < 31u && ((adrp_reg_mask & (1u << rn)) != 0u)) {
        mask = 0xFF8003FFu;
      }
      if (rd < 31u) adrp_reg_mask &= ~(1u << rd);
    } else if ((w & 0x3B000000u) == 0x39000000u) {
      // LDR/LDRSW/STR (unsigned imm): if Rn came from ADRP, mask imm12[21:10]; GPR loads clear rt
      const uint8_t rn = static_cast<uint8_t>((w >> 5) & 31u);
      const uint8_t rt = static_cast<uint8_t>(w & 31u);
      if (rn < 31u && ((adrp_reg_mask & (1u << rn)) != 0u)) {
        mask = 0xFFC003FFu;
      }
      const uint32_t opc = (w >> 22) & 3u;
      const bool is_fp = (w & 0x04000000u) != 0u;
      const bool is_prfm = (!is_fp && ((w >> 30) == 3u) && (opc == 2u));
      if (!is_fp && !is_prfm && opc != 0u && rt < 31u) {
        adrp_reg_mask &= ~(1u << rt);
      }
    } else if ((w & 0x3A000000u) == 0x28000000u) {
      // LDP / STP: GPR loads overwrite Rt/Rt2; writeback updates Rn; STP preserves Rt
      const bool is_fp = (w & 0x04000000u) != 0u;
      const bool is_load = (w & 0x00400000u) != 0u;
      if (!is_fp && is_load) {
        const uint8_t rt = static_cast<uint8_t>(w & 31u);
        const uint8_t rt2 = static_cast<uint8_t>((w >> 10) & 31u);
        if (rt < 31u) adrp_reg_mask &= ~(1u << rt);
        if (rt2 < 31u) adrp_reg_mask &= ~(1u << rt2);
      }
      const uint32_t wb_mode = (w >> 23) & 3u;
      if (wb_mode == 1u || wb_mode == 3u) {
        const uint8_t rn = static_cast<uint8_t>((w >> 5) & 31u);
        if (rn < 31u) adrp_reg_mask &= ~(1u << rn);
      }
    } else if ((w & 0x3B000000u) == 0x38000000u) {
      // Unscaled / pre- / post-index / reg-offset LDR/LDRSW: GPR loads clear rt
      const uint32_t opc = (w >> 22) & 3u;
      const bool is_fp = (w & 0x04000000u) != 0u;
      const bool is_prfm = (!is_fp && ((w >> 30) == 3u) && (opc == 2u));
      if (!is_fp && !is_prfm && opc != 0u) {
        const uint8_t rt = static_cast<uint8_t>(w & 31u);
        if (rt < 31u) adrp_reg_mask &= ~(1u << rt);
      }
    } else if ((w & 0x1F800000u) == 0x12800000u ||
               (w & 0x1F000000u) == 0x0A000000u ||
               (w & 0x1F000000u) == 0x0B000000u) {
      // MOVZ/MOVN/MOVK, Logical shifted reg, Add/Sub shifted reg: clear rd
      const uint8_t rd = static_cast<uint8_t>(w & 31u);
      if (rd < 31u) adrp_reg_mask &= ~(1u << rd);
    }

    write_u32_le(out_norm, off, w & mask);
    write_u32_le(out_mask, off, mask);
  }

  for (uint32_t i = norm_len; i < max_bytes; ++i) {
    out_norm[i] = 0u;
    out_mask[i] = 0u;
  }
  return norm_len;
}

inline uint32_t normalize_arm64_slice_with_flags(
    const uint8_t* code_ptr,
    uint32_t code_len,
    uint32_t flags,
    uint8_t* out_norm,
    uint8_t* out_mask,
    uint32_t max_bytes) {
  if ((flags & HEX_SIG_FLAG_CROSS_TOOLCHAIN) != 0u) {
    return normalize_arm64_slice_cross_toolchain(code_ptr, code_len, out_norm, out_mask, max_bytes);
  }
  return normalize_arm64_slice_legacy(code_ptr, code_len, out_norm, out_mask, max_bytes);
}

// Helper to consume x86-64 ModRM + optional SIB + displacement (including SIB mod==0 && base==5 disp32)
inline void consume_x64_modrm(
    const uint8_t* code_ptr,
    uint32_t norm_len,
    uint32_t& p,
    uint8_t* out_norm,
    uint8_t* out_mask) {
  if (p >= norm_len) return;
  const uint8_t modrm = code_ptr[p++];
  const uint8_t mod = (modrm >> 6) & 3u;
  const uint8_t rm = modrm & 7u;

  bool sib_disp32 = false;
  if (mod != 3u && rm == 4u) {
    if (p >= norm_len) {
      p = norm_len;
      return;
    }
    const uint8_t sib = code_ptr[p++];
    if (mod == 0u && (sib & 7u) == 5u) {
      sib_disp32 = true;  // Mandatory 4-byte disp32 with no base register
    }
  }

  if (mod == 0u && rm == 5u) {
    // RIP-relative disp32 -> mask 4 bytes
    for (uint32_t k = 0u; k < 4u && (p + k) < norm_len; ++k) {
      out_norm[p + k] = 0u;
      out_mask[p + k] = 0u;
    }
    p = (p + 4u <= norm_len) ? (p + 4u) : norm_len;
  } else if (sib_disp32 || mod == 2u) {
    p = (p + 4u <= norm_len) ? (p + 4u) : norm_len;
  } else if (mod == 1u) {
    p = (p + 1u <= norm_len) ? (p + 1u) : norm_len;
  }
}

inline bool x64_two_byte_has_modrm(uint8_t op2) {
  if (op2 >= 0x40u && op2 <= 0x4Fu) return true;
  if (op2 >= 0x90u && op2 <= 0x9Fu) return true;
  if (op2 == 0xB6u || op2 == 0xB7u || op2 == 0xBEu || op2 == 0xBFu || op2 == 0xAFu || op2 == 0x1Fu) {
    return true;
  }
  if (op2 == 0xA3u || op2 == 0xABu || op2 == 0xB3u || op2 == 0xBBu || op2 == 0xBCu || op2 == 0xBDu) {
    return true;
  }
  if ((op2 >= 0x10u && op2 <= 0x17u) || (op2 >= 0x28u && op2 <= 0x2Fu)) return true;
  return false;
}

// Normalize x86-64 prologue bytes (masks PC-relative CALL/JMP/Jcc/RIP-rel disp32 & imm64)
inline uint32_t normalize_x64_slice(
    const uint8_t* code_ptr,
    uint32_t code_len,
    uint8_t* out_norm,
    uint8_t* out_mask,
    uint32_t max_bytes) {
  const uint32_t norm_len = code_len < max_bytes ? code_len : max_bytes;
  for (uint32_t i = 0u; i < max_bytes; ++i) {
    out_norm[i] = (i < norm_len) ? code_ptr[i] : 0u;
    out_mask[i] = (i < norm_len) ? 0xFFu : 0u;
  }

  auto mask_range = [&](uint32_t start, uint32_t count) {
    for (uint32_t k = 0u; k < count && (start + k) < norm_len; ++k) {
      out_norm[start + k] = 0u;
      out_mask[start + k] = 0u;
    }
  };

  uint32_t pos = 0u;
  while (pos < norm_len) {
    // ENDBR64: F3 0F 1E FA
    if (pos + 4u <= norm_len && code_ptr[pos] == 0xF3u && code_ptr[pos + 1u] == 0x0Fu &&
        code_ptr[pos + 2u] == 0x1Eu && code_ptr[pos + 3u] == 0xFAu) {
      pos += 4u;
      continue;
    }

    uint32_t p = pos;
    bool has_66 = false;
    while (p < norm_len) {
      const uint8_t b = code_ptr[p];
      if (b == 0x66u) {
        has_66 = true;
        ++p;
      } else if (b == 0x67u || b == 0xF0u || b == 0xF2u || b == 0xF3u ||
                 b == 0x2Eu || b == 0x3Eu || b == 0x26u || b == 0x64u || b == 0x65u) {
        ++p;
      } else {
        break;
      }
    }

    uint8_t rex = 0u;
    if (p < norm_len && (code_ptr[p] & 0xF0u) == 0x40u) {
      rex = code_ptr[p];
      ++p;
    }
    if (p >= norm_len) break;

    const uint8_t op = code_ptr[p++];

    if (op == 0xE8u || op == 0xE9u) {
      mask_range(p, 4u);
      pos = (p + 4u <= norm_len) ? (p + 4u) : norm_len;
      continue;
    }

    if (op == 0xEBu || (op >= 0x70u && op <= 0x7Fu)) {
      mask_range(p, 1u);
      pos = (p + 1u <= norm_len) ? (p + 1u) : norm_len;
      continue;
    }

    if (op == 0x0Fu && p < norm_len) {
      const uint8_t op2 = code_ptr[p++];
      if (op2 >= 0x80u && op2 <= 0x8Fu) {
        mask_range(p, 4u);
        pos = (p + 4u <= norm_len) ? (p + 4u) : norm_len;
        continue;
      }
      if (op2 == 0xBAu) {
        consume_x64_modrm(code_ptr, norm_len, p, out_norm, out_mask);
        p = (p + 1u <= norm_len) ? (p + 1u) : norm_len;
        pos = p;
        continue;
      }
      if (x64_two_byte_has_modrm(op2)) {
        consume_x64_modrm(code_ptr, norm_len, p, out_norm, out_mask);
        pos = p;
        continue;
      }
      pos = p;
      continue;
    }

    if ((op >= 0x50u && op <= 0x5Fu) || op == 0x90u || op == 0xC3u) {
      pos = p;
      continue;
    }

    if (op >= 0xB8u && op <= 0xBFu) {
      const uint32_t imm_len = ((rex & 0x08u) != 0u) ? 8u : (has_66 ? 2u : 4u);
      if (imm_len >= 4u) mask_range(p, imm_len);
      pos = (p + imm_len <= norm_len) ? (p + imm_len) : norm_len;
      continue;
    }

    // Immediate-only non-ModRM instructions (PUSH imm, MOV r8 imm8, ALU AL/rAX imm, RET imm16)
    if (op == 0x6Au || (op >= 0xB0u && op <= 0xB7u) ||
        op == 0x04u || op == 0x0Cu || op == 0x14u || op == 0x1Cu ||
        op == 0x24u || op == 0x2Cu || op == 0x34u || op == 0x3Cu || op == 0xA8u) {
      pos = (p + 1u <= norm_len) ? (p + 1u) : norm_len;
      continue;
    }
    if (op == 0x68u ||
        op == 0x05u || op == 0x0Du || op == 0x15u || op == 0x1Du ||
        op == 0x25u || op == 0x2Du || op == 0x35u || op == 0x3Du || op == 0xA9u) {
      const uint32_t ilen = has_66 ? 2u : 4u;
      pos = (p + ilen <= norm_len) ? (p + ilen) : norm_len;
      continue;
    }
    if (op == 0xC2u) {
      pos = (p + 2u <= norm_len) ? (p + 2u) : norm_len;
      continue;
    }

    const bool has_modrm =
        (op == 0x00u || op == 0x01u || op == 0x02u || op == 0x03u ||
         op == 0x08u || op == 0x09u || op == 0x0Au || op == 0x0Bu ||
         op == 0x20u || op == 0x21u || op == 0x22u || op == 0x23u ||
         op == 0x28u || op == 0x29u || op == 0x2Au || op == 0x2Bu ||
         op == 0x30u || op == 0x31u || op == 0x32u || op == 0x33u ||
         op == 0x38u || op == 0x39u || op == 0x3Au || op == 0x3Bu ||
         op == 0x63u || op == 0x69u || op == 0x6Bu ||
         op == 0x80u || op == 0x81u || op == 0x83u || op == 0x84u ||
         op == 0x85u || op == 0x86u || op == 0x87u ||
         op == 0x88u || op == 0x89u || op == 0x8Au || op == 0x8Bu || op == 0x8Du ||
         op == 0xC0u || op == 0xC1u || op == 0xC6u || op == 0xC7u ||
         op == 0xD0u || op == 0xD1u || op == 0xD2u || op == 0xD3u ||
         op == 0xF6u || op == 0xF7u || op == 0xFEu || op == 0xFFu);
    if (has_modrm && p < norm_len) {
      const uint8_t modrm = code_ptr[p];
      consume_x64_modrm(code_ptr, norm_len, p, out_norm, out_mask);
      if (op == 0x80u || op == 0x83u || op == 0xC0u || op == 0xC1u || op == 0xC6u || op == 0x6Bu) {
        p = (p + 1u <= norm_len) ? (p + 1u) : norm_len;
      } else if (op == 0x81u || op == 0xC7u || op == 0x69u) {
        const uint32_t ilen = has_66 ? 2u : 4u;
        p = (p + ilen <= norm_len) ? (p + ilen) : norm_len;
      } else if (op == 0xF6u && (((modrm >> 3) & 7u) <= 1u)) {
        p = (p + 1u <= norm_len) ? (p + 1u) : norm_len;
      } else if (op == 0xF7u && (((modrm >> 3) & 7u) <= 1u)) {
        const uint32_t ilen = has_66 ? 2u : 4u;
        p = (p + ilen <= norm_len) ? (p + ilen) : norm_len;
      }
      pos = p;
      continue;
    }

    pos = p;
  }

  return norm_len;
}

inline uint16_t compute_normalized_x64_tail_crc16(const uint8_t* ptr, uint32_t len) {
  uint16_t crc = 0xFFFFu;
  uint32_t pos = 0u;
  while (pos < len) {
    const uint32_t insn_start = pos;
    uint32_t mask_start = len;
    uint32_t mask_count = 0u;

    // ENDBR64: F3 0F 1E FA
    if (pos + 4u <= len && ptr[pos] == 0xF3u && ptr[pos + 1u] == 0x0Fu &&
        ptr[pos + 2u] == 0x1Eu && ptr[pos + 3u] == 0xFAu) {
      pos += 4u;
    } else {
      uint32_t p = pos;
      bool has_66 = false;
      while (p < len) {
        const uint8_t b = ptr[p];
        if (b == 0x66u) {
          has_66 = true;
          ++p;
        } else if (b == 0x67u || b == 0xF0u || b == 0xF2u || b == 0xF3u ||
                   b == 0x2Eu || b == 0x3Eu || b == 0x26u || b == 0x64u || b == 0x65u) {
          ++p;
        } else {
          break;
        }
      }
      uint8_t rex = 0u;
      if (p < len && (ptr[p] & 0xF0u) == 0x40u) {
        rex = ptr[p];
        ++p;
      }
      if (p >= len) {
        pos = len;
      } else {
        const uint8_t op = ptr[p++];
        auto parse_modrm = [&]() {
          if (p >= len) return;
          const uint8_t modrm = ptr[p++];
          const uint8_t mod = (modrm >> 6) & 3u;
          const uint8_t rm = modrm & 7u;
          bool sib_disp32 = false;
          if (mod != 3u && rm == 4u) {
            if (p >= len) {
              p = len;
              return;
            }
            const uint8_t sib = ptr[p++];
            if (mod == 0u && (sib & 7u) == 5u) sib_disp32 = true;
          }
          if (mod == 0u && rm == 5u) {
            mask_start = p;
            mask_count = 4u;
            p = (p + 4u <= len) ? (p + 4u) : len;
          } else if (sib_disp32 || mod == 2u) {
            p = (p + 4u <= len) ? (p + 4u) : len;
          } else if (mod == 1u) {
            p = (p + 1u <= len) ? (p + 1u) : len;
          }
        };

        if (op == 0xE8u || op == 0xE9u) {
          mask_start = p;
          mask_count = 4u;
          pos = (p + 4u <= len) ? (p + 4u) : len;
        } else if (op == 0xEBu || (op >= 0x70u && op <= 0x7Fu)) {
          mask_start = p;
          mask_count = 1u;
          pos = (p + 1u <= len) ? (p + 1u) : len;
        } else if (op == 0x0Fu && p < len) {
          const uint8_t op2 = ptr[p++];
          if (op2 >= 0x80u && op2 <= 0x8Fu) {
            mask_start = p;
            mask_count = 4u;
            pos = (p + 4u <= len) ? (p + 4u) : len;
          } else if (op2 == 0xBAu) {
            parse_modrm();
            p = (p + 1u <= len) ? (p + 1u) : len;
            pos = p;
          } else if (x64_two_byte_has_modrm(op2)) {
            parse_modrm();
            pos = p;
          } else {
            pos = p;
          }
        } else if ((op >= 0x50u && op <= 0x5Fu) || op == 0x90u || op == 0xC3u) {
          pos = p;
        } else if (op >= 0xB8u && op <= 0xBFu) {
          const uint32_t imm_len = ((rex & 0x08u) != 0u) ? 8u : (has_66 ? 2u : 4u);
          if (imm_len >= 4u) {
            mask_start = p;
            mask_count = imm_len;
          }
          pos = (p + imm_len <= len) ? (p + imm_len) : len;
        } else {
          const bool has_modrm =
              (op == 0x88u || op == 0x89u || op == 0x8Au || op == 0x8Bu || op == 0x8Du ||
               op == 0x81u || op == 0x83u || op == 0x85u || op == 0x01u || op == 0x03u ||
               op == 0x29u || op == 0x2Bu || op == 0x31u || op == 0x33u || op == 0x39u ||
               op == 0x3Bu || op == 0xC1u || op == 0xC7u || op == 0xFFu);
          if (has_modrm && p < len) {
            parse_modrm();
            if (op == 0x83u || op == 0xC1u) {
              p = (p + 1u <= len) ? (p + 1u) : len;
            } else if (op == 0x81u || op == 0xC7u) {
              const uint32_t ilen = has_66 ? 2u : 4u;
              p = (p + ilen <= len) ? (p + ilen) : len;
            }
            pos = p;
          } else {
            pos = p;
          }
        }
      }
    }

    for (uint32_t k = insn_start; k < pos; ++k) {
      const uint8_t b = (k >= mask_start && (k - mask_start) < mask_count) ? 0u : ptr[k];
      crc = crc16_ccitt_update(crc, &b, 1u);
    }
  }
  return crc;
}

inline uint16_t compute_normalized_tail_crc16(
    const uint8_t* code_ptr,
    uint32_t code_len,
    uint32_t tail_offset,
    uint32_t tail_len,
    uint32_t arch,
    uint32_t flags) {
  if (tail_len == 0u || tail_offset > code_len || tail_len > code_len - tail_offset) {
    return 0u;
  }
  const uint8_t* tail_ptr = code_ptr + tail_offset;
  if (arch != HEX_SIG_ARCH_ARM64) {
    return compute_normalized_x64_tail_crc16(tail_ptr, tail_len);
  }
  const bool cross_tc = (flags & HEX_SIG_FLAG_CROSS_TOOLCHAIN) != 0u;
  const uint32_t aligned = tail_len & ~3u;
  uint16_t crc = 0xFFFFu;
  uint32_t adrp_reg_mask = 0u;
  uint8_t norm_word[4];

  for (uint32_t off = 0u; off < aligned; off += 4u) {
    const uint32_t w = read_u32_le(tail_ptr, off);
    uint32_t mask = 0xFFFFFFFFu;
    if (cross_tc) {
      if ((w & 0x9F000000u) == 0x90000000u) {
        mask = 0x9F00001Fu;
        const uint8_t rd = static_cast<uint8_t>(w & 31u);
        if (rd < 31u) adrp_reg_mask |= (1u << rd);
      } else if ((w & 0x9F000000u) == 0x10000000u) {
        mask = 0x9F00001Fu;
        const uint8_t rd = static_cast<uint8_t>(w & 31u);
        if (rd < 31u) adrp_reg_mask &= ~(1u << rd);
      } else if ((w & 0x7C000000u) == 0x14000000u) {
        mask = 0xFC000000u;
      } else if ((w & 0xFF000010u) == 0x54000000u) {
        mask = 0xFF00001Fu;
      } else if ((w & 0x7E000000u) == 0x34000000u) {
        mask = 0xFF00001Fu;
      } else if ((w & 0x7E000000u) == 0x36000000u) {
        mask = 0xFFF8001Fu;
      } else if ((w & 0x3B000000u) == 0x18000000u) {
        mask = 0xFF00001Fu;
        const uint8_t rd = static_cast<uint8_t>(w & 31u);
        if (rd < 31u) adrp_reg_mask &= ~(1u << rd);
      } else if ((w & 0x1F800000u) == 0x11000000u) {
        const uint8_t rn = static_cast<uint8_t>((w >> 5) & 31u);
        const uint8_t rd = static_cast<uint8_t>(w & 31u);
        if (rn < 31u && ((adrp_reg_mask & (1u << rn)) != 0u)) {
          mask = 0xFF8003FFu;
        }
        if (rd < 31u) adrp_reg_mask &= ~(1u << rd);
      } else if ((w & 0x3B000000u) == 0x39000000u) {
        const uint8_t rn = static_cast<uint8_t>((w >> 5) & 31u);
        const uint8_t rt = static_cast<uint8_t>(w & 31u);
        if (rn < 31u && ((adrp_reg_mask & (1u << rn)) != 0u)) {
          mask = 0xFFC003FFu;
        }
        if (rt < 31u && (((w >> 22) & 3u) != 0u)) {
          adrp_reg_mask &= ~(1u << rt);
        }
      } else if ((w & 0x1F800000u) == 0x12800000u ||
                 (w & 0x1F000000u) == 0x0A000000u ||
                 (w & 0x1F000000u) == 0x0B000000u) {
        const uint8_t rd = static_cast<uint8_t>(w & 31u);
        if (rd < 31u) adrp_reg_mask &= ~(1u << rd);
      }
    } else {
      if ((w & 0x1F000000u) == 0x10000000u) {
        mask = 0x9F00001Fu;
        const uint8_t rd = static_cast<uint8_t>(w & 31u);
        if (rd < 31u) adrp_reg_mask |= (1u << rd);
      } else if ((w & 0x7C000000u) == 0x14000000u) {
        mask = 0xFC000000u;
      } else if ((w & 0xFF000010u) == 0x54000000u) {
        mask = 0xFF00001Fu;
      } else if ((w & 0x7E000000u) == 0x34000000u) {
        mask = 0xFF00001Fu;
      } else if ((w & 0x7E000000u) == 0x36000000u) {
        mask = 0xFFF8001Fu;
      } else if ((w & 0x3B000000u) == 0x18000000u) {
        mask = 0xFF00001Fu;
      } else if ((w & 0x7F800000u) == 0x11000000u) {
        const uint8_t rn = static_cast<uint8_t>((w >> 5) & 31u);
        const uint8_t rd = static_cast<uint8_t>(w & 31u);
        if (rn < 31u && ((adrp_reg_mask & (1u << rn)) != 0u)) {
          mask = 0xFFC003FFu;
        }
        if (rd < 31u) adrp_reg_mask &= ~(1u << rd);
      } else if ((w & 0x3B000000u) == 0x39000000u) {
        const uint8_t rn = static_cast<uint8_t>((w >> 5) & 31u);
        const uint8_t rt = static_cast<uint8_t>(w & 31u);
        if (rn < 31u && ((adrp_reg_mask & (1u << rn)) != 0u)) {
          mask = 0xFFC003FFu;
        }
        if (rt < 31u && ((w & 0x00400000u) != 0u)) adrp_reg_mask &= ~(1u << rt);
      } else {
        const uint8_t rd = static_cast<uint8_t>(w & 31u);
        if (rd < 31u) adrp_reg_mask &= ~(1u << rd);
      }
    }
    write_u32_le(norm_word, 0u, w & mask);
    crc = crc16_ccitt_update(crc, norm_word, 4u);
  }
  if (aligned < tail_len) {
    crc = crc16_ccitt_update(crc, tail_ptr + aligned, tail_len - aligned);
  }
  return crc;
}

inline HexSigEntry read_entry_le(const uint8_t* base, uint32_t off) {
  HexSigEntry e{};
  e.prologue_hash64 = read_u64_le(base, off + 0x00u);
  e.name_off = read_u32_le(base, off + 0x08u);
  e.name_len = read_u16_le(base, off + 0x0Cu);
  e.tail_crc16 = read_u16_le(base, off + 0x0Eu);
  e.tail_offset = read_u16_le(base, off + 0x10u);
  e.tail_len = read_u16_le(base, off + 0x12u);
  e.flags = read_u16_le(base, off + 0x14u);
  e.arch = base[off + 0x16u];
  e.prologue_len = base[off + 0x17u];
  e.min_func_len = read_u16_le(base, off + 0x18u);
  e.lib_id = read_u16_le(base, off + 0x1Au);
  e.base_confidence = read_u16_le(base, off + 0x1Cu);
  e.reserved = read_u16_le(base, off + 0x1Eu);
  for (uint32_t i = 0u; i < 32u; ++i) {
    e.pattern[i] = base[off + 0x20u + i];
    e.wildcard_mask[i] = base[off + 0x40u + i];
  }
  return e;
}

inline void build_bss_index() {
  g_index_count = 0u;
  g_masked_count = 0u;
  g_len_span_count = 0u;
  if (g_pack.entry_count > kMaxIndexEntries) {
    g_index_complete = false;
    return;
  }
  g_index_complete = true;
  const uint32_t n = g_pack.entry_count;
  for (uint32_t i = 0u; i < n; ++i) {
    const uint32_t eoff = g_pack.entries_off + i * static_cast<uint32_t>(sizeof(HexSigEntry));
    const uint16_t eflags = read_u16_le(g_pack.pack_ptr, eoff + 0x14u);
    const uint8_t plen = g_pack.pack_ptr[eoff + 0x17u];
    bool is_masked = (eflags & (HEX_SIG_ENTRY_VERSION_MASKED | HEX_SIG_ENTRY_HAS_WILDCARDS)) != 0u;
    if (!is_masked) {
      for (uint32_t b = 0u; b < plen; ++b) {
        if (g_pack.pack_ptr[eoff + 0x40u + b] != 0xFFu) {
          is_masked = true;
          break;
        }
      }
    }
    if (is_masked) {
      g_masked_indices[g_masked_count++] = i;
    } else {
      g_index[g_index_count].hash64 = read_u64_le(g_pack.pack_ptr, eoff + 0x00u);
      g_index[g_index_count].entry_idx = i;
      g_index[g_index_count].prologue_len = plen;
      g_index[g_index_count].pad[0] = 0u;
      g_index[g_index_count].pad[1] = 0u;
      g_index[g_index_count].pad[2] = 0u;
      ++g_index_count;
    }
  }
  heapsort_index(g_index, g_index_count);

  uint32_t pos = 0u;
  while (pos < g_index_count && g_len_span_count < 32u) {
    const uint8_t plen = g_index[pos].prologue_len;
    uint32_t end = pos + 1u;
    while (end < g_index_count && g_index[end].prologue_len == plen) {
      ++end;
    }
    g_len_spans[g_len_span_count].begin = pos;
    g_len_spans[g_len_span_count].end = end;
    g_len_spans[g_len_span_count].prologue_len = plen;
    g_len_spans[g_len_span_count].pad[0] = 0u;
    g_len_spans[g_len_span_count].pad[1] = 0u;
    g_len_spans[g_len_span_count].pad[2] = 0u;
    ++g_len_span_count;
    pos = end;
  }
}

inline int32_t classify_arm64_struct_insn(uint32_t w) {
  if (w == 0xD503201Fu ||  // nop
      w == 0xD503241Fu ||  // bti
      w == 0xD503245Fu ||  // bti c
      w == 0xD503249Fu ||  // bti j
      w == 0xD50324DFu ||  // bti jc
      w == 0xD503233Fu ||  // paciasp
      w == 0xD503237Fu ||  // pacibsp
      w == 0xD50323BFu ||  // autiasp
      w == 0xD50323FFu) {  // autibsp
    return -1;
  }
  if (w == 0xD65F03C0u || (w & 0xFFFFFC1Fu) == 0xD65F0000u) return 0;  // RET
  if (w == 0xD4000001u) return 1;                                      // SVC #0
  if ((w & 0xFC000000u) == 0x94000000u) return 2;                      // BL
  if ((w & 0xFC000000u) == 0x14000000u) return 3;                      // B
  if ((w & 0xFF000010u) == 0x54000000u ||
      (w & 0x7E000000u) == 0x34000000u ||
      (w & 0x7E000000u) == 0x36000000u) {
    return 4;  // B.cond / CBZ / TBZ
  }
  if ((w & 0xFFFFFC1Fu) == 0xD63F0000u || (w & 0xFFFFFC1Fu) == 0xD61F0000u) return 5;  // BLR / BR
  if ((w & 0x1F000000u) == 0x10000000u) return 6;                                      // ADR / ADRP
  if ((w & 0x3A000000u) == 0x28000000u) return 7;                                      // LDP / STP
  if ((w & 0x3B000000u) == 0x39000000u ||
      (w & 0x3B200C00u) == 0x38000000u ||
      (w & 0x3B000000u) == 0x18000000u) {
    return (((w >> 22) & 3u) == 0u) ? 8 : 9;  // STR vs LDR
  }
  if ((w & 0x1F800000u) == 0x12800000u) return 10;  // MOVZ / MOVN / MOVK
  if ((w & 0x1F000000u) == 0x11000000u || (w & 0x1F000000u) == 0x0B000000u) {
    return ((w & 0x20000000u) != 0u) ? 11 : 12;  // ADDS/SUBS vs ADD/SUB
  }
  if ((w & 0x1F000000u) == 0x12000000u ||
      (w & 0x1F000000u) == 0x0A000000u ||
      (w & 0x1F800000u) == 0x13000000u) {
    return 13;  // Logical / bitfield
  }
  if ((w & 0x1F000000u) == 0x1B000000u || (w & 0x1FE00000u) == 0x1AC00000u) return 14;  // MUL/DIV/2-src
  return 15;                                                                            // SIMD/FP/atomics/other
}

inline bool compute_adrp_page(uint64_t pc, uint32_t w, uint64_t& out_page) {
  const uint32_t immlo = (w >> 29) & 3u;
  const uint32_t immhi = (w >> 5) & 0x7FFFFu;
  const uint32_t imm21 = (immhi << 2) | immlo;
  const uint64_t page_base = pc & ~0xFFFULL;
  if ((imm21 & 0x100000u) != 0u) {
    // Negative 21-bit signed displacement via subtraction (zero signed-shift UB)
    const uint64_t mag_pages = static_cast<uint64_t>((1u << 21) - imm21);
    const uint64_t mag_bytes = mag_pages << 12;
    if (mag_bytes > page_base) return false;
    out_page = page_base - mag_bytes;
  } else {
    const uint64_t pos_bytes = static_cast<uint64_t>(imm21) << 12;
    if (pos_bytes > UINT64_MAX - page_base) return false;
    out_page = page_base + pos_bytes;
  }
  return true;
}

inline uint64_t isqrt64(uint64_t x) {
  if (x == 0ULL) return 0ULL;
  uint64_t res = 0ULL;
  uint64_t bit = 1ULL << 62;
  while (bit > x) bit >>= 2;
  while (bit != 0ULL) {
    if (x >= res + bit) {
      x -= res + bit;
      res = (res >> 1) + bit;
    } else {
      res >>= 1;
    }
    bit >>= 2;
  }
  return res;
}

inline void reset_match_result(HexSigMatchResult* out_result) {
  out_result->query_hash64 = 0ULL;
  out_result->entry_index = 0xFFFFFFFFu;
  out_result->name_off = 0xFFFFFFFFu;
  out_result->name_len = 0u;
  out_result->lib_id = 0xFFFFu;
  out_result->confidence = 0u;
  out_result->runner_up_conf = 0u;
  out_result->matched_bits = 0u;
  out_result->tail_crc16_actual = 0u;
  out_result->status = HEX_SIG_MATCH_NONE;
  out_result->tail_crc_matched = 0u;
  out_result->candidate_count = 0u;
}

}  // namespace

extern "C" {

HEX_WASM_EXPORT("hex_hexsig_mount")
HexStatus hex_hexsig_mount(const uint8_t* pack_ptr, uint32_t pack_len) {
  if (pack_ptr == nullptr || pack_len < sizeof(HexSigHeader) || pack_len > kMaxPackBytes) {
    return HEX_ERR_INVALID_ARG;
  }

  // Validate header magic "HSIG" and version == 1
  if (pack_ptr[0] != 'H' || pack_ptr[1] != 'S' || pack_ptr[2] != 'I' || pack_ptr[3] != 'G') {
    return HEX_ERR_INVALID_ARG;
  }
  const uint16_t version = read_u16_le(pack_ptr, 0x04u);
  const uint16_t arch_mask = read_u16_le(pack_ptr, 0x06u);
  const uint32_t entry_count = read_u32_le(pack_ptr, 0x08u);
  const uint32_t entries_off = read_u32_le(pack_ptr, 0x0Cu);
  const uint32_t str_pool_off = read_u32_le(pack_ptr, 0x10u);
  const uint32_t str_pool_len = read_u32_le(pack_ptr, 0x14u);
  const uint32_t total_size = read_u32_le(pack_ptr, 0x18u);
  const uint32_t expected_crc = read_u32_le(pack_ptr, 0x1Cu);

  if (version != 1u) return HEX_ERR_UNSUPPORTED;
  if (arch_mask == 0u || (arch_mask & ~(HEX_SIG_ARCH_ARM64 | HEX_SIG_ARCH_X64)) != 0u) {
    return HEX_ERR_INVALID_ARG;
  }
  if (total_size != pack_len) return HEX_ERR_INVALID_ARG;
  if (entries_off < sizeof(HexSigHeader) || (entries_off & 7u) != 0u || entries_off > pack_len) {
    return HEX_ERR_INVALID_ARG;
  }

  // Overflow-safe section bounds checks
  const uint32_t max_entries = (pack_len - entries_off) / static_cast<uint32_t>(sizeof(HexSigEntry));
  if (entry_count > max_entries) return HEX_ERR_INVALID_ARG;
  const uint64_t entries_end64 =
      static_cast<uint64_t>(entries_off) +
      static_cast<uint64_t>(entry_count) * static_cast<uint64_t>(sizeof(HexSigEntry));
  if (entries_end64 > static_cast<uint64_t>(pack_len)) return HEX_ERR_INVALID_ARG;
  const uint32_t entries_end = static_cast<uint32_t>(entries_end64);

  if (str_pool_off < entries_end || str_pool_off > pack_len) return HEX_ERR_INVALID_ARG;
  if (str_pool_len > pack_len - str_pool_off) return HEX_ERR_INVALID_ARG;

  // Verify FNV-1a 32-bit pack checksum
  const uint32_t actual_crc = fnv1a_32_pack(pack_ptr, pack_len);
  if (actual_crc != expected_crc) return HEX_ERR_INVALID_ARG;

  // Validate every entry's metadata and string pool bounds
  const uint8_t* str_pool = pack_ptr + str_pool_off;
  for (uint32_t i = 0u; i < entry_count; ++i) {
    const uint32_t eoff = entries_off + i * static_cast<uint32_t>(sizeof(HexSigEntry));
    const HexSigEntry e = read_entry_le(pack_ptr, eoff);
    if (e.arch != HEX_SIG_ARCH_ARM64 && e.arch != HEX_SIG_ARCH_X64) {
      return HEX_ERR_INVALID_ARG;
    }
    if ((e.arch & arch_mask) == 0u) {
      return HEX_ERR_INVALID_ARG;
    }
    if (e.prologue_len < 4u || e.prologue_len > 32u) {
      return HEX_ERR_INVALID_ARG;
    }
    if (e.arch == HEX_SIG_ARCH_ARM64 && (e.prologue_len & 3u) != 0u) {
      return HEX_ERR_INVALID_ARG;
    }
    if (e.name_len == 0u || e.name_off >= str_pool_len || e.name_len >= str_pool_len - e.name_off) {
      return HEX_ERR_INVALID_ARG;
    }
    if (str_pool[e.name_off + e.name_len] != 0u) {
      return HEX_ERR_INVALID_ARG;
    }
    if (e.base_confidence > 1000u) {
      return HEX_ERR_INVALID_ARG;
    }
    uint16_t fixed_bits = 0u;
    for (uint32_t b = 0u; b < e.prologue_len; ++b) {
      fixed_bits = static_cast<uint16_t>(fixed_bits + popcnt8(e.wildcard_mask[b]));
    }
    if (fixed_bits == 0u) {
      return HEX_ERR_INVALID_ARG;
    }
  }

  uint8_t* dst = hex_type_arena_alloc_slot(HEX_ARENA_SLOT_HSIG1, pack_len);
  if (dst == nullptr) return HEX_ERR_OOM;
  if (dst != pack_ptr) {
    hex::mem_move(dst, pack_ptr, pack_len);
  }
  HexTypeArenaSlotInfo slot_info = {};
  if (hex_type_arena_slot_info(HEX_ARENA_SLOT_HSIG1, &slot_info) != HEX_OK) {
    return HEX_ERR_INTERNAL;
  }

  g_pack.mounted = true;
  g_pack.pack_ptr = dst;
  g_pack.pack_len = pack_len;
  g_pack.arena_generation = slot_info.generation;
  g_pack.arch_mask = arch_mask;
  g_pack.entry_count = entry_count;
  g_pack.entries_off = entries_off;
  g_pack.str_pool_off = str_pool_off;
  g_pack.str_pool_len = str_pool_len;
  build_bss_index();
  return HEX_OK;
}

HEX_WASM_EXPORT("hex_hexsig_strip_arm64_landing_pads")
uint32_t hex_hexsig_strip_arm64_landing_pads(
    const uint8_t* code_ptr,
    uint32_t code_len,
    uint32_t max_skip) {
  if (code_ptr == nullptr || code_len < 8u || max_skip == 0u) {
    return 0u;
  }
  uint32_t skipped = 0u;
  uint32_t offset = 0u;
  while (skipped < max_skip && offset <= code_len - 8u) {
    const uint32_t w = read_u32_le(code_ptr, offset);
    if (!is_arm64_landing_pad(w)) {
      break;
    }
    offset += 4u;
    skipped += 1u;
  }
  return offset;
}

HEX_WASM_EXPORT("hex_hexsig_normalize_arm64")
HexStatus hex_hexsig_normalize_arm64(
    const uint8_t* code_ptr,
    uint32_t code_len,
    uint8_t* out_norm32,
    uint8_t* out_mask32,
    uint64_t* out_hash64) {
  if (code_ptr == nullptr || out_norm32 == nullptr || out_mask32 == nullptr || code_len < 4u) {
    return HEX_ERR_INVALID_ARG;
  }
  if (out_hash64 != nullptr && (reinterpret_cast<uintptr_t>(out_hash64) & 7u) != 0u) {
    return HEX_ERR_INVALID_ARG;
  }
  const uint32_t nlen = normalize_arm64_slice_legacy(code_ptr, code_len, out_norm32, out_mask32, 32u);
  if (out_hash64 != nullptr) {
    *out_hash64 = fnv1a_64(out_norm32, nlen);
  }
  return HEX_OK;
}

HEX_WASM_EXPORT("hex_hexsig_normalize_arm64_ex")
HexStatus hex_hexsig_normalize_arm64_ex(
    const uint8_t* code_ptr,
    uint32_t code_len,
    uint32_t flags,
    uint8_t* out_norm32,
    uint8_t* out_mask32,
    uint64_t* out_hash64) {
  if (code_ptr == nullptr || out_norm32 == nullptr || out_mask32 == nullptr || code_len < 4u) {
    return HEX_ERR_INVALID_ARG;
  }
  if (out_hash64 != nullptr && (reinterpret_cast<uintptr_t>(out_hash64) & 7u) != 0u) {
    return HEX_ERR_INVALID_ARG;
  }
  uint32_t skipped = 0u;
  if ((flags & HEX_SIG_FLAG_STRIP_LANDING_PADS) != 0u) {
    skipped = hex_hexsig_strip_arm64_landing_pads(code_ptr, code_len, kDefaultArm64MaxLandingPadSkip);
  }
  const uint8_t* eff_ptr = code_ptr + skipped;
  const uint32_t eff_len = code_len - skipped;
  if (eff_len < 4u) {
    return HEX_ERR_INVALID_ARG;
  }
  const uint32_t nlen = normalize_arm64_slice_with_flags(eff_ptr, eff_len, flags, out_norm32, out_mask32, 32u);
  if (out_hash64 != nullptr) {
    *out_hash64 = fnv1a_64(out_norm32, nlen);
  }
  return HEX_OK;
}

HEX_WASM_EXPORT("hex_hexsig_normalize_x64")
HexStatus hex_hexsig_normalize_x64(
    const uint8_t* code_ptr,
    uint32_t code_len,
    uint8_t* out_norm32,
    uint8_t* out_mask32,
    uint64_t* out_hash64) {
  if (code_ptr == nullptr || out_norm32 == nullptr || out_mask32 == nullptr || code_len < 1u) {
    return HEX_ERR_INVALID_ARG;
  }
  if (out_hash64 != nullptr && (reinterpret_cast<uintptr_t>(out_hash64) & 7u) != 0u) {
    return HEX_ERR_INVALID_ARG;
  }
  const uint32_t nlen = normalize_x64_slice(code_ptr, code_len, out_norm32, out_mask32, 32u);
  if (out_hash64 != nullptr) {
    *out_hash64 = fnv1a_64(out_norm32, nlen);
  }
  return HEX_OK;
}

HEX_WASM_EXPORT("hex_hexsig_match_fn")
HexStatus hex_hexsig_match_fn(
    const uint8_t* code_ptr,
    uint32_t code_len,
    uint32_t arch,
    HexSigMatchResult* out_result) {
  return hex_hexsig_match_fn_ex(code_ptr, code_len, code_len, arch, 0u, 0u, out_result);
}

HEX_WASM_EXPORT("hex_hexsig_match_fn_ex")
HexStatus hex_hexsig_match_fn_ex(
    const uint8_t* code_ptr,
    uint32_t code_len,
    uint32_t func_size,
    uint32_t arch,
    uint32_t flags,
    uint32_t min_confidence,
    HexSigMatchResult* out_result) {
  if (code_ptr == nullptr || out_result == nullptr || code_len < 4u) {
    return HEX_ERR_INVALID_ARG;
  }
  if ((reinterpret_cast<uintptr_t>(out_result) & (alignof(HexSigMatchResult) - 1u)) != 0u) {
    return HEX_ERR_INVALID_ARG;
  }
  if (arch != HEX_SIG_ARCH_ARM64 && arch != HEX_SIG_ARCH_X64) {
    return HEX_ERR_INVALID_ARG;
  }

  reset_match_result(out_result);

  if (!is_pack_live()) {
    return HEX_ERR_INVALID_ARG;
  }

  const uint32_t bounded_len = (func_size > 0u && func_size < code_len) ? func_size : code_len;
  uint32_t skipped = 0u;
  if (arch == HEX_SIG_ARCH_ARM64 && (flags & HEX_SIG_FLAG_STRIP_LANDING_PADS) != 0u) {
    skipped = hex_hexsig_strip_arm64_landing_pads(code_ptr, bounded_len, kDefaultArm64MaxLandingPadSkip);
  }
  const uint8_t* eff_ptr = code_ptr + skipped;
  const uint32_t eff_len = bounded_len - skipped;
  if (eff_len < 4u) {
    return HEX_OK;
  }

  const uint32_t raw_func_size = (func_size > 0u) ? func_size : bounded_len;
  const uint32_t effective_func_size = (raw_func_size > skipped) ? (raw_func_size - skipped) : 0u;

  uint8_t q_norm[32];
  uint8_t q_mask[32];
  uint32_t q_len = 0u;
  if (arch == HEX_SIG_ARCH_ARM64) {
    q_len = normalize_arm64_slice_with_flags(eff_ptr, eff_len, flags, q_norm, q_mask, 32u);
  } else {
    q_len = normalize_x64_slice(eff_ptr, eff_len, q_norm, q_mask, 32u);
  }
  if (q_len < 4u) {
    return HEX_OK;
  }
  const uint64_t q_hash64 = fnv1a_64(q_norm, q_len);
  out_result->query_hash64 = q_hash64;

  const uint8_t* str_pool = g_pack.pack_ptr + g_pack.str_pool_off;
  const uint32_t str_pool_len = g_pack.str_pool_len;

  // Track best matches grouped by longest prologue_len
  uint8_t best_plen = 0u;
  uint32_t best_idx = 0xFFFFFFFFu;
  uint32_t best_name_off = 0xFFFFFFFFu;
  uint16_t best_name_len = 0u;
  uint16_t best_lib_id = 0xFFFFu;
  uint16_t best_conf = 0u;
  uint16_t second_conf = 0u;
  uint16_t best_bits = 0u;
  uint16_t best_crc = 0u;
  uint8_t best_tail_ok = 0u;
  uint16_t distinct_names_at_best_plen = 0u;
  uint16_t total_cands_at_best_plen = 0u;

  auto evaluate_entry = [&](uint32_t entry_idx) {
    const uint32_t eoff = g_pack.entries_off + entry_idx * static_cast<uint32_t>(sizeof(HexSigEntry));
    const HexSigEntry e = read_entry_le(g_pack.pack_ptr, eoff);

    if (e.arch != arch) return;
    if (e.prologue_len < best_plen) return;
    if (eff_len < e.min_func_len || effective_func_size < e.min_func_len || q_len < e.prologue_len) return;

    if ((flags & HEX_SIG_FLAG_SHORT_STUB_GUARD) != 0u &&
        e.prologue_len < 32u &&
        effective_func_size > static_cast<uint32_t>(e.prologue_len) + 8u) {
      return;
    }

    bool bytes_ok = true;
    uint16_t fixed_bits = 0u;
    for (uint32_t b = 0u; b < e.prologue_len; ++b) {
      const uint8_t m = e.wildcard_mask[b];
      if ((q_norm[b] & m) != (e.pattern[b] & m)) {
        bytes_ok = false;
        break;
      }
      fixed_bits = static_cast<uint16_t>(fixed_bits + popcnt8(m));
    }
    if (!bytes_ok || fixed_bits == 0u || e.base_confidence > 1000u) return;

    uint8_t tail_matched = 0u;
    uint16_t actual_crc = 0u;
    if ((e.flags & HEX_SIG_ENTRY_HAS_TAIL_CRC) != 0u && e.tail_len > 0u) {
      if (static_cast<uint32_t>(e.tail_offset) > eff_len ||
          static_cast<uint32_t>(e.tail_len) > eff_len - static_cast<uint32_t>(e.tail_offset)) {
        return;
      }
      actual_crc = compute_normalized_tail_crc16(eff_ptr, eff_len, e.tail_offset, e.tail_len, arch, flags);
      if (actual_crc != e.tail_crc16) return;
      tail_matched = 1u;
    }

    const uint32_t base_c = e.base_confidence > 0u ? e.base_confidence : 850u;
    const uint32_t total_bits = static_cast<uint32_t>(e.prologue_len) * 8u;
    uint32_t score = (total_bits > 0u) ? ((base_c / 2u) + ((base_c - base_c / 2u) * fixed_bits) / total_bits) : 0u;
    if (tail_matched) score += 100u;
    if (e.prologue_len == 32u) score += 20u;
    if (score > 1000u) score = 1000u;
    const uint16_t conf = static_cast<uint16_t>(score);
    if (conf < min_confidence) return;

    if (e.prologue_len > best_plen) {
      best_plen = e.prologue_len;
      best_idx = entry_idx;
      best_name_off = e.name_off;
      best_name_len = e.name_len;
      best_lib_id = e.lib_id;
      best_conf = conf;
      second_conf = 0u;
      best_bits = fixed_bits;
      best_crc = actual_crc;
      best_tail_ok = tail_matched;
      distinct_names_at_best_plen = 1u;
      total_cands_at_best_plen = 1u;
      return;
    }

    // Same best_plen
    if (total_cands_at_best_plen < 0xFFFFu) ++total_cands_at_best_plen;
    const bool same_name = equal_pool_names(
        str_pool, str_pool_len, best_name_off, best_name_len, e.name_off, e.name_len);
    if (!same_name) {
      if (distinct_names_at_best_plen < 0xFFFFu) ++distinct_names_at_best_plen;
      if (conf > best_conf) {
        second_conf = best_conf;
        best_conf = conf;
        best_idx = entry_idx;
        best_name_off = e.name_off;
        best_name_len = e.name_len;
        best_lib_id = e.lib_id;
        best_bits = fixed_bits;
        best_crc = actual_crc;
        best_tail_ok = tail_matched;
      } else if (conf > second_conf) {
        second_conf = conf;
      }
    } else if (conf > best_conf) {
      best_conf = conf;
      best_idx = entry_idx;
      best_name_off = e.name_off;
      best_name_len = e.name_len;
      best_lib_id = e.lib_id;
      best_bits = fixed_bits;
      best_crc = actual_crc;
      best_tail_ok = tail_matched;
    }
  };

  const bool use_hash_prefilter =
      ((flags & HEX_SIG_FLAG_HASH_PREFILTER) != 0u) &&
      ((g_index_count + g_masked_count) == g_pack.entry_count);

  if (use_hash_prefilter) {
    // Binary search each prologue_len span in descending order; stop once longest prologue_len matches.
    for (uint32_t s = 0u; s < g_len_span_count; ++s) {
      const HsigLenSpan& span = g_len_spans[s];
      if (span.prologue_len > q_len) continue;
      if (best_plen > 0u && span.prologue_len < best_plen) break;

      const uint64_t target_hash =
          (span.prologue_len == q_len) ? q_hash64 : fnv1a_64(q_norm, span.prologue_len);

      uint32_t lo = span.begin;
      uint32_t hi = span.end;
      while (lo < hi) {
        const uint32_t mid = lo + ((hi - lo) >> 1);
        if (g_index[mid].hash64 < target_hash) {
          lo = mid + 1u;
        } else {
          hi = mid;
        }
      }
      while (lo < span.end && g_index[lo].hash64 == target_hash) {
        evaluate_entry(g_index[lo].entry_idx);
        ++lo;
      }
    }
    if (g_masked_count > 0u) {
      for (uint32_t mi = 0u; mi < g_masked_count; ++mi) {
        evaluate_entry(g_masked_indices[mi]);
      }
    }
  } else {
    for (uint32_t i = 0u; i < g_pack.entry_count; ++i) {
      evaluate_entry(i);
    }
  }

  out_result->candidate_count = total_cands_at_best_plen;
  if (best_idx != 0xFFFFFFFFu) {
    out_result->entry_index = best_idx;
    out_result->name_off = best_name_off;
    out_result->name_len = best_name_len;
    out_result->lib_id = best_lib_id;
    out_result->confidence = best_conf;
    out_result->runner_up_conf = second_conf;
    out_result->matched_bits = best_bits;
    out_result->tail_crc16_actual = best_crc;
    out_result->tail_crc_matched = best_tail_ok;

    const uint16_t margin = (best_conf >= second_conf) ? static_cast<uint16_t>(best_conf - second_conf) : 0u;
    if (distinct_names_at_best_plen > 1u && margin < kMinAmbiguityMargin) {
      out_result->status = HEX_SIG_MATCH_AMBIGUOUS;
    } else if (best_tail_ok) {
      out_result->status = HEX_SIG_MATCH_FULL;
    } else {
      out_result->status = HEX_SIG_MATCH_PROLOGUE;
    }
  }

  return HEX_OK;
}

HEX_WASM_EXPORT("hex_hexsig_match_batch")
uint32_t hex_hexsig_match_batch(
    const uint8_t* code_buf,
    uint32_t code_buf_len,
    const HexSigBatchReq* reqs,
    uint32_t req_count,
    uint32_t arch,
    uint32_t flags,
    uint32_t min_confidence,
    HexSigMatchResult* out_results) {
  if (code_buf == nullptr || reqs == nullptr || out_results == nullptr || req_count == 0u) {
    return 0u;
  }
  if (arch != HEX_SIG_ARCH_ARM64 && arch != HEX_SIG_ARCH_X64) {
    return 0u;
  }
  if (!is_pack_live()) {
    return 0u;
  }
  const uint32_t count = req_count < kMaxBatchReqs ? req_count : kMaxBatchReqs;
  for (uint32_t i = 0u; i < count; ++i) {
    const HexSigBatchReq& req = reqs[i];
    if (req.code_off > code_buf_len || req.code_len > code_buf_len - req.code_off || req.code_len < 4u) {
      reset_match_result(&out_results[i]);
      continue;
    }
    hex_hexsig_match_fn_ex(
        code_buf + req.code_off,
        req.code_len,
        req.func_size,
        arch,
        flags,
        min_confidence,
        &out_results[i]);
  }
  return count;
}

HEX_WASM_EXPORT("hex_hexsig_extract_arm64_struct_features_batch")
uint32_t hex_hexsig_extract_arm64_struct_features_batch(
    const uint8_t* code_buf,
    uint32_t code_buf_len,
    const HexArm64StructReq* reqs,
    uint32_t req_count,
    uint32_t rodata_lo_lo,
    uint32_t rodata_lo_hi,
    uint32_t rodata_hi_lo,
    uint32_t rodata_hi_hi,
    HexArm64StructFeatures* out_feats,
    uint64_t* out_rodata_vas,
    uint32_t max_rodata_vas,
    uint32_t* out_rodata_total) {
  if (out_rodata_total != nullptr) {
    *out_rodata_total = 0u;
  }
  if (code_buf == nullptr || reqs == nullptr || out_feats == nullptr || req_count == 0u) {
    return 0u;
  }
  const uint64_t rodata_lo =
      static_cast<uint64_t>(rodata_lo_lo) | (static_cast<uint64_t>(rodata_lo_hi) << 32);
  const uint64_t rodata_hi =
      static_cast<uint64_t>(rodata_hi_lo) | (static_cast<uint64_t>(rodata_hi_hi) << 32);
  const bool filter_rodata = (rodata_lo < rodata_hi);

  const uint32_t count = req_count < kMaxBatchReqs ? req_count : kMaxBatchReqs;
  uint32_t rodata_total = 0u;

  for (uint32_t idx = 0u; idx < count; ++idx) {
    HexArm64StructFeatures& f = out_feats[idx];
    for (uint32_t h = 0u; h < 16u; ++h) f.hist[h] = 0u;
    f.effective_insns = 0u;
    for (uint32_t s = 0u; s < 8u; ++s) f.syscalls[s] = 0u;
    for (uint32_t c = 0u; c < 16u; ++c) f.consts[c] = 0u;
    for (uint32_t q = 0u; q < 20u; ++q) f.seq20[q] = 0u;
    f.seq20_len = 0u;
    f.syscall_count = 0u;
    f.const_count = 0u;
    f.pad0 = 0u;
    f.rodata_va_off = rodata_total;
    f.rodata_va_count = 0u;
    f.reserved0 = 0u;
    f.reserved1 = 0u;
    f.reserved2 = 0u;

    const HexArm64StructReq& req = reqs[idx];
    if (req.code_off > code_buf_len || req.code_len > code_buf_len - req.code_off || req.code_len < 4u) {
      continue;
    }
    const uint8_t* bytes = code_buf + req.code_off;
    uint32_t n_insns = req.code_len >> 2;
    if (n_insns > kMaxStructInsns) n_insns = kMaxStructInsns;

    int32_t last_x8_imm = -1;
    uint32_t last_x8_age = 99u;
    uint32_t adrp_valid_mask = 0u;
    uint64_t adrp_page[31];
    for (uint32_t r = 0u; r < 31u; ++r) adrp_page[r] = 0ULL;

    const uint32_t fn_rodata_start = rodata_total;
    uint32_t fn_rodata_cnt = 0u;

    for (uint32_t i = 0u; i < n_insns; ++i) {
      const uint32_t w = read_u32_le(bytes, i << 2);
      const int32_t cls = classify_arm64_struct_insn(w);
      if (cls >= 0) {
        f.hist[static_cast<uint32_t>(cls)] += 1u;
        f.effective_insns += 1u;
        if (f.seq20_len < 20u) {
          f.seq20[f.seq20_len++] = static_cast<uint8_t>(cls);
        }
      }

      // Syscall tracking: mov x8/w8, #imm16 -> svc #0
      if ((w & 0x7FE0001Fu) == 0x52800008u) {
        last_x8_imm = static_cast<int32_t>((w >> 5) & 0xFFFFu);
        last_x8_age = 0u;
      } else if (w == 0xD4000001u && last_x8_age <= 10u && last_x8_imm >= 0) {
        const uint16_t nr = static_cast<uint16_t>(last_x8_imm);
        bool exists = false;
        for (uint8_t k = 0u; k < f.syscall_count; ++k) {
          if (f.syscalls[k] == nr) {
            exists = true;
            break;
          }
        }
        if (!exists && f.syscall_count < 8u) {
          f.syscalls[f.syscall_count++] = nr;
        }
      } else if (last_x8_age < 0xFFFFFFFFu) {
        last_x8_age += 1u;
      }

      // Distinctive MOVZ / MOVK 16-bit constants
      if ((w & 0x7F800000u) == 0x52800000u || (w & 0x7F800000u) == 0x72800000u) {
        const uint16_t imm16 = static_cast<uint16_t>((w >> 5) & 0xFFFFu);
        if (imm16 >= 0x100u && imm16 != 0xFFFFu &&
            imm16 != 0x1000u && imm16 != 0x2000u && imm16 != 0x4000u && imm16 != 0x8000u) {
          bool exists = false;
          for (uint8_t k = 0u; k < f.const_count; ++k) {
            if (f.consts[k] == imm16) {
              exists = true;
              break;
            }
          }
          if (!exists && f.const_count < 16u) {
            f.consts[f.const_count++] = imm16;
          }
        }
      }

      // ADRP + 64-bit ADD (imm) -> .rodata VA extraction
      if ((w & 0x9F000000u) == 0x90000000u) {
        const uint8_t rd = static_cast<uint8_t>(w & 31u);
        if (rd < 31u) {
          const uint64_t insn_off = static_cast<uint64_t>(i) << 2;
          uint64_t page = 0ULL;
          if (insn_off <= UINT64_MAX - req.func_va &&
              compute_adrp_page(req.func_va + insn_off, w, page)) {
            adrp_page[rd] = page;
            adrp_valid_mask |= (1u << rd);
          } else {
            adrp_valid_mask &= ~(1u << rd);
          }
        }
      } else if ((w & 0xFF800000u) == 0x91000000u) {
        // 64-bit ADD (immediate): sf=1, op=0, S=0
        const uint8_t rn = static_cast<uint8_t>((w >> 5) & 31u);
        const uint8_t rd = static_cast<uint8_t>(w & 31u);
        if (rn < 31u && ((adrp_valid_mask & (1u << rn)) != 0u)) {
          const uint32_t imm12 = (w >> 10) & 0xFFFu;
          const uint32_t sh = (w >> 22) & 1u;
          const uint64_t add_off = static_cast<uint64_t>(imm12) << (sh != 0u ? 12u : 0u);
          if (add_off <= UINT64_MAX - adrp_page[rn]) {
            const uint64_t va = adrp_page[rn] + add_off;
            const bool in_range = !filter_rodata || (va >= rodata_lo && va < rodata_hi);
            if (in_range && out_rodata_vas != nullptr &&
                fn_rodata_cnt < kMaxRodataVasPerFn && rodata_total < max_rodata_vas) {
              bool dup = false;
              for (uint32_t k = 0u; k < fn_rodata_cnt; ++k) {
                if (out_rodata_vas[fn_rodata_start + k] == va) {
                  dup = true;
                  break;
                }
              }
              if (!dup) {
                out_rodata_vas[rodata_total++] = va;
                fn_rodata_cnt += 1u;
              }
            }
          }
        }
        if (rd < 31u) adrp_valid_mask &= ~(1u << rd);
      } else if ((w & 0x9F000000u) == 0x10000000u ||
                 (w & 0x3B000000u) == 0x18000000u ||
                 (w & 0x1F800000u) == 0x12800000u ||
                 (w & 0x1F000000u) == 0x0A000000u ||
                 (w & 0x1F000000u) == 0x0B000000u) {
        const uint8_t rd = static_cast<uint8_t>(w & 31u);
        if (rd < 31u) adrp_valid_mask &= ~(1u << rd);
      } else if ((w & 0x3B000000u) == 0x39000000u && (((w >> 22) & 3u) != 0u)) {
        const uint8_t rt = static_cast<uint8_t>(w & 31u);
        if (rt < 31u) adrp_valid_mask &= ~(1u << rt);
      }
    }

    f.rodata_va_count = fn_rodata_cnt;
  }

  if (out_rodata_total != nullptr) {
    *out_rodata_total = rodata_total;
  }
  return count;
}

HEX_WASM_EXPORT("hex_hexsig_score_struct_batch")
uint32_t hex_hexsig_score_struct_batch(
    const uint32_t* fn_hist16,
    uint32_t fn_n,
    const HexStructScoreCand* cands,
    uint32_t cand_count,
    uint32_t min_margin_x1000,
    HexStructScoreOut* out_scores,
    HexStructGroupResult* out_group) {
  if (out_group != nullptr) {
    out_group->best_idx = 0xFFFFFFFFu;
    out_group->best_score_x1000 = 0u;
    out_group->margin_x1000 = 0u;
    out_group->status = HEX_STRUCT_GROUP_NONE;
  }
  if (fn_hist16 == nullptr || cands == nullptr || out_scores == nullptr || cand_count == 0u) {
    return 0u;
  }

  uint32_t qh[16];
  uint64_t na = 0ULL;
  for (uint32_t b = 0u; b < 16u; ++b) {
    const uint32_t v = fn_hist16[b] < kMaxStructInsns ? fn_hist16[b] : kMaxStructInsns;
    qh[b] = v;
    na += static_cast<uint64_t>(v) * static_cast<uint64_t>(v);
  }
  const uint32_t clamped_fn_n = fn_n < kMaxStructInsns ? fn_n : kMaxStructInsns;

  const uint32_t count = cand_count < kMaxBatchReqs ? cand_count : kMaxBatchReqs;
  uint32_t best_idx = 0xFFFFFFFFu;
  uint32_t best_score = 0u;
  uint32_t second_score = 0u;
  uint32_t pass_count = 0u;

  for (uint32_t i = 0u; i < count; ++i) {
    const HexStructScoreCand& c = cands[i];
    HexStructScoreOut& out = out_scores[i];
    out.passed = 0u;
    out.score_x1000 = 0u;
    out.cos_x1000 = 0u;
    out.size_sim_x1000 = 0u;

    const uint32_t clamped_cand_n = c.cand_n < kMaxStructInsns ? c.cand_n : kMaxStructInsns;
    const uint32_t max_n = clamped_fn_n > clamped_cand_n ? clamped_fn_n : clamped_cand_n;
    const uint32_t min_n = clamped_fn_n < clamped_cand_n ? clamped_fn_n : clamped_cand_n;
    const uint32_t size_sim_x1000 = (max_n > 0u) ? ((min_n * 1000u) / max_n) : 0u;

    uint64_t dot = 0ULL;
    uint64_t nb = 0ULL;
    for (uint32_t b = 0u; b < 16u; ++b) {
      const uint32_t cv = c.cand_hist[b] < kMaxStructInsns ? c.cand_hist[b] : kMaxStructInsns;
      dot += static_cast<uint64_t>(qh[b]) * static_cast<uint64_t>(cv);
      nb += static_cast<uint64_t>(cv) * static_cast<uint64_t>(cv);
    }

    uint32_t cos_x1000 = 0u;
    if (na > 0ULL && nb > 0ULL) {
      // na <= 16 * 4096^2 = 2.68e8, so na * nb <= 7.2e16 < UINT64_MAX (1.84e19)
      const uint64_t denom = isqrt64(na * nb);
      if (denom > 0ULL) {
        const uint64_t raw_cos = (dot * 1000ULL) / denom;
        cos_x1000 = raw_cos > 1000ULL ? 1000u : static_cast<uint32_t>(raw_cos);
      }
    }

    out.cos_x1000 = cos_x1000;
    out.size_sim_x1000 = size_sim_x1000;

    const bool has_rec = (c.cand_flags & HEX_STRUCT_CAND_HAS_REC) != 0u;
    bool passed = false;
    uint32_t score = 0u;

    if (c.pass_mode == HEX_STRUCT_PASS_STRING) {
      if (has_rec && max_n > 0u) {
        if (c.str_len < 8u) {
          passed = (size_sim_x1000 >= 650u && cos_x1000 >= 900u);
        } else {
          passed = (size_sim_x1000 >= 450u && cos_x1000 >= 800u);
        }
        if (passed) {
          score = (cos_x1000 * 6u + size_sim_x1000 * 4u) / 10u;
        }
      }
    } else if (c.pass_mode == HEX_STRUCT_PASS_SYSCALL) {
      if (!has_rec) {
        if (clamped_cand_n >= 1u && clamped_cand_n <= 4u &&
            clamped_fn_n >= 1u && clamped_fn_n <= 4u) {
          const uint32_t diff = (clamped_fn_n > clamped_cand_n)
                                    ? (clamped_fn_n - clamped_cand_n)
                                    : (clamped_cand_n - clamped_fn_n);
          if (diff <= 1u) {
            passed = true;
            score = 950u;
          }
        }
      } else if (max_n > 0u) {
        if (clamped_cand_n <= 8u) {
          passed = (size_sim_x1000 >= 500u);
          if (passed) {
            score = (size_sim_x1000 * 6u + cos_x1000 * 4u) / 10u;
          }
        } else {
          passed = (size_sim_x1000 >= 500u && cos_x1000 >= 850u);
          if (passed) {
            score = (cos_x1000 * 5u + size_sim_x1000 * 5u) / 10u;
          }
        }
      }
    } else if (c.pass_mode == HEX_STRUCT_PASS_SEQ20) {
      if (has_rec && clamped_fn_n >= 20u && size_sim_x1000 >= 800u && cos_x1000 >= 960u) {
        passed = true;
        score = (cos_x1000 * 7u + size_sim_x1000 * 3u) / 10u;
      }
    } else if (c.pass_mode == HEX_STRUCT_PASS_CALLGRAPH) {
      if (has_rec && max_n > 0u) {
        const uint32_t shared_edges =
            static_cast<uint32_t>(c.shared_callees) + static_cast<uint32_t>(c.shared_callers);
        const uint32_t jaccard_x1000 =
            (c.union_edges > 0u)
                ? ((shared_edges * 1000u) / static_cast<uint32_t>(c.union_edges))
                : 0u;
        if (shared_edges == 1u) {
          passed = (c.is_anchor_neighbor != 0u &&
                    c.min_neighbor_deg <= 3u &&
                    cos_x1000 >= 970u &&
                    size_sim_x1000 >= 850u);
        } else if (shared_edges >= 2u) {
          const uint32_t min_cos = (clamped_fn_n >= 500u) ? 960u : 910u;
          passed = (c.min_neighbor_deg <= 16u &&
                    jaccard_x1000 >= 450u &&
                    cos_x1000 >= min_cos &&
                    size_sim_x1000 >= 600u);
        }
        if (passed) {
          const uint32_t capped_jacc = jaccard_x1000 > 1000u ? 1000u : jaccard_x1000;
          const uint32_t raw_const_bonus = static_cast<uint32_t>(c.const_hits) * 60u;
          const uint32_t const_bonus = raw_const_bonus > 150u ? 150u : raw_const_bonus;
          const uint32_t sys_bonus = (c.sys_hit != 0u) ? 200u : 0u;
          const uint32_t multi_bonus = (shared_edges >= 2u) ? 80u : 0u;
          score = (cos_x1000 * 42u + size_sim_x1000 * 16u + capped_jacc * 32u) / 100u +
                  const_bonus + sys_bonus + multi_bonus;
        }
      }
    } else if (c.pass_mode == HEX_STRUCT_PASS_HSIG_VERIFY) {
      if (has_rec && max_n > 0u) {
        passed = (size_sim_x1000 >= 650u && cos_x1000 >= 800u);
        if (passed) {
          score = (cos_x1000 * 6u + size_sim_x1000 * 4u) / 10u;
        }
      }
    }

    if (passed) {
      out.passed = 1u;
      out.score_x1000 = score;
      pass_count += 1u;
      if (best_idx == 0xFFFFFFFFu || score > best_score) {
        if (best_idx != 0xFFFFFFFFu) {
          second_score = best_score;
        }
        best_score = score;
        best_idx = i;
      } else if (score > second_score) {
        second_score = score;
      }
    }
  }

  if (out_group != nullptr && best_idx != 0xFFFFFFFFu) {
    out_group->best_idx = best_idx;
    out_group->best_score_x1000 = best_score;
    const uint32_t margin = (pass_count > 1u && best_score >= second_score)
                                ? (best_score - second_score)
                                : best_score;
    out_group->margin_x1000 = margin;
    if (pass_count > 1u && margin < min_margin_x1000) {
      out_group->status = HEX_STRUCT_GROUP_AMBIGUOUS;
    } else {
      out_group->status = HEX_STRUCT_GROUP_PASS;
    }
  }

  return count;
}

HEX_WASM_EXPORT("hex_hexsig_match_fn_candidates")
uint32_t hex_hexsig_match_fn_candidates(
    const uint8_t* fn_bytes,
    uint32_t fn_bytes_len,
    uint32_t func_size,
    uint32_t arch,
    uint32_t flags,
    uint32_t min_confidence,
    uint32_t max_candidates,
    HexSigCandidate* out_candidates,
    uint32_t out_cap_count) {
  if (fn_bytes == nullptr || out_candidates == nullptr || fn_bytes_len < 4u ||
      max_candidates == 0u || out_cap_count == 0u) {
    return 0xFFFFFFFFu;
  }
  if ((reinterpret_cast<uintptr_t>(out_candidates) & (alignof(HexSigCandidate) - 1u)) != 0u) {
    return 0xFFFFFFFFu;
  }
  if (arch != HEX_SIG_ARCH_ARM64 && arch != HEX_SIG_ARCH_X64) {
    return 0xFFFFFFFFu;
  }
  if (!is_pack_live()) {
    return 0xFFFFFFFFu;
  }

  const uint32_t bounded_len = (func_size > 0u && func_size < fn_bytes_len) ? func_size : fn_bytes_len;
  uint32_t skipped = 0u;
  if (arch == HEX_SIG_ARCH_ARM64 && (flags & HEX_SIG_FLAG_STRIP_LANDING_PADS) != 0u) {
    skipped = hex_hexsig_strip_arm64_landing_pads(fn_bytes, bounded_len, kDefaultArm64MaxLandingPadSkip);
  }
  const uint8_t* eff_ptr = fn_bytes + skipped;
  const uint32_t eff_len = bounded_len - skipped;
  if (eff_len < 4u) {
    return 0u;
  }

  const uint32_t raw_func_size = (func_size > 0u) ? func_size : bounded_len;
  const uint32_t effective_func_size = (raw_func_size > skipped) ? (raw_func_size - skipped) : 0u;

  uint8_t q_norm[32];
  uint8_t q_mask[32];
  uint32_t q_len = 0u;
  if (arch == HEX_SIG_ARCH_ARM64) {
    q_len = normalize_arm64_slice_with_flags(eff_ptr, eff_len, flags, q_norm, q_mask, 32u);
  } else {
    q_len = normalize_x64_slice(eff_ptr, eff_len, q_norm, q_mask, 32u);
  }
  if (q_len < 4u) {
    return 0u;
  }
  const uint64_t q_hash64 = fnv1a_64(q_norm, q_len);

  const uint8_t* str_pool = g_pack.pack_ptr + g_pack.str_pool_off;
  const uint32_t str_pool_len = g_pack.str_pool_len;

  constexpr uint32_t kMaxCollected = 32u;
  HexSigCandidate collected[kMaxCollected];
  uint32_t collected_count = 0u;

  auto candidate_is_better = [](const HexSigCandidate& a, const HexSigCandidate& b) -> bool {
    const bool a_full = (a.match_kind == HEX_SIG_CAND_MATCH_FULL);
    const bool b_full = (b.match_kind == HEX_SIG_CAND_MATCH_FULL);
    if (a.prologue_len != b.prologue_len) return a.prologue_len > b.prologue_len;
    if (a_full != b_full) return a_full;
    if (a.confidence != b.confidence) return a.confidence > b.confidence;
    return a.entry_index < b.entry_index;
  };

  auto collect_entry = [&](uint32_t entry_idx) {
    const uint32_t eoff = g_pack.entries_off + entry_idx * static_cast<uint32_t>(sizeof(HexSigEntry));
    const HexSigEntry e = read_entry_le(g_pack.pack_ptr, eoff);

    if (e.arch != arch) return;
    if (eff_len < e.min_func_len || effective_func_size < e.min_func_len || q_len < e.prologue_len) return;

    if ((flags & HEX_SIG_FLAG_SHORT_STUB_GUARD) != 0u &&
        e.prologue_len < 32u &&
        effective_func_size > static_cast<uint32_t>(e.prologue_len) + 8u) {
      return;
    }

    bool bytes_ok = true;
    uint16_t fixed_bits = 0u;
    for (uint32_t b = 0u; b < e.prologue_len; ++b) {
      const uint8_t m = e.wildcard_mask[b];
      if ((q_norm[b] & m) != (e.pattern[b] & m)) {
        bytes_ok = false;
        break;
      }
      fixed_bits = static_cast<uint16_t>(fixed_bits + popcnt8(m));
    }
    if (!bytes_ok || fixed_bits == 0u || e.base_confidence > 1000u) return;

    uint8_t tail_matched = 0u;
    if ((e.flags & HEX_SIG_ENTRY_HAS_TAIL_CRC) != 0u && e.tail_len > 0u) {
      if (static_cast<uint32_t>(e.tail_offset) > eff_len ||
          static_cast<uint32_t>(e.tail_len) > eff_len - static_cast<uint32_t>(e.tail_offset)) {
        return;
      }
      const uint16_t actual_crc = compute_normalized_tail_crc16(eff_ptr, eff_len, e.tail_offset, e.tail_len, arch, flags);
      if (actual_crc != e.tail_crc16) return;
      tail_matched = 1u;
    }

    const uint32_t base_c = e.base_confidence > 0u ? e.base_confidence : 850u;
    const uint32_t total_bits = static_cast<uint32_t>(e.prologue_len) * 8u;
    uint32_t score = (total_bits > 0u) ? ((base_c / 2u) + ((base_c - base_c / 2u) * fixed_bits) / total_bits) : 0u;
    if (tail_matched) score += 100u;
    if (e.prologue_len == 32u) score += 20u;
    if (score > 1000u) score = 1000u;
    const uint16_t conf = static_cast<uint16_t>(score);
    if (conf < min_confidence) return;

    uint8_t mkind = HEX_SIG_CAND_MATCH_PROLOGUE;
    if ((e.flags & HEX_SIG_ENTRY_VERSION_MASKED) != 0u) {
      mkind = HEX_SIG_CAND_MATCH_VERSION_MASKED;
    } else if (tail_matched != 0u) {
      mkind = HEX_SIG_CAND_MATCH_FULL;
    }

    HexSigCandidate cand{};
    cand.name_off = e.name_off;
    cand.name_len = static_cast<uint32_t>(e.name_len);
    cand.confidence = conf;
    cand.match_kind = mkind;
    cand.prologue_len = e.prologue_len;
    cand.entry_index = entry_idx;

    // Deduplicate by symbol name, keeping highest-ranked candidate
    for (uint32_t k = 0u; k < collected_count; ++k) {
      if (equal_pool_names(str_pool, str_pool_len,
                           collected[k].name_off, static_cast<uint16_t>(collected[k].name_len),
                           e.name_off, e.name_len)) {
        if (candidate_is_better(cand, collected[k])) {
          collected[k] = cand;
        }
        return;
      }
    }

    auto cand_ranks_higher = [](const HexSigCandidate& a, const HexSigCandidate& b) -> bool {
      if (a.prologue_len != b.prologue_len) return a.prologue_len > b.prologue_len;
      const bool a_full = (a.match_kind == HEX_SIG_CAND_MATCH_FULL);
      const bool b_full = (b.match_kind == HEX_SIG_CAND_MATCH_FULL);
      if (a_full != b_full) return a_full;
      if (a.confidence != b.confidence) return a.confidence > b.confidence;
      return a.entry_index < b.entry_index;
    };

    HexSigCandidate new_cand{};
    new_cand.name_off = e.name_off;
    new_cand.name_len = static_cast<uint32_t>(e.name_len);
    new_cand.confidence = conf;
    new_cand.match_kind = mkind;
    new_cand.prologue_len = e.prologue_len;
    new_cand.entry_index = entry_idx;

    if (collected_count < kMaxCollected) {
      collected[collected_count++] = new_cand;
    } else {
      uint32_t worst_idx = 0u;
      for (uint32_t k = 1u; k < kMaxCollected; ++k) {
        if (cand_ranks_higher(collected[worst_idx], collected[k])) {
          worst_idx = k;
        }
      }
      if (cand_ranks_higher(new_cand, collected[worst_idx])) {
        collected[worst_idx] = new_cand;
      }
    }
  };

  const bool use_hash_prefilter =
      ((flags & HEX_SIG_FLAG_HASH_PREFILTER) != 0u) &&
      ((g_index_count + g_masked_count) == g_pack.entry_count);

  if (use_hash_prefilter) {
    uint8_t best_exact_plen = 0u;
    for (uint32_t s = 0u; s < g_len_span_count; ++s) {
      const HsigLenSpan& span = g_len_spans[s];
      if (span.prologue_len > q_len) continue;
      if (best_exact_plen > 0u && span.prologue_len < best_exact_plen) break;

      const uint64_t target_hash =
          (span.prologue_len == q_len) ? q_hash64 : fnv1a_64(q_norm, span.prologue_len);

      uint32_t lo = span.begin;
      uint32_t hi = span.end;
      while (lo < hi) {
        const uint32_t mid = lo + ((hi - lo) >> 1);
        if (g_index[mid].hash64 < target_hash) {
          lo = mid + 1u;
        } else {
          hi = mid;
        }
      }
      const uint32_t before_cnt = collected_count;
      while (lo < span.end && g_index[lo].hash64 == target_hash) {
        collect_entry(g_index[lo].entry_idx);
        ++lo;
      }
      if (collected_count > before_cnt && best_exact_plen == 0u) {
        best_exact_plen = span.prologue_len;
      }
    }
    if (g_masked_count > 0u) {
      for (uint32_t mi = 0u; mi < g_masked_count; ++mi) {
        collect_entry(g_masked_indices[mi]);
      }
    }
  } else {
    for (uint32_t i = 0u; i < g_pack.entry_count; ++i) {
      collect_entry(i);
    }
  }

  // Insertion sort by (prologue_len DESC, match_kind==FULL DESC, confidence DESC, entry_index ASC)
  for (uint32_t i = 1u; i < collected_count; ++i) {
    const HexSigCandidate key = collected[i];
    uint32_t j = i;
    while (j > 0u && candidate_is_better(key, collected[j - 1u])) {
      collected[j] = collected[j - 1u];
      --j;
    }
    collected[j] = key;
  }

  uint32_t limit = max_candidates < out_cap_count ? max_candidates : out_cap_count;
  if (limit > 8u) limit = 8u;
  const uint32_t out_count = collected_count < limit ? collected_count : limit;
  for (uint32_t i = 0u; i < out_count; ++i) {
    out_candidates[i] = collected[i];
  }
  return out_count;
}

}  // extern "C"
