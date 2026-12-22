#include "hex_abi.hpp"

#if defined(HEX_UNIFIED_WASM)
namespace hex::runtime { Arena* shared_scratch_arena(); }
#endif

namespace {

constexpr uint32_t kMaxBytes = 4u * 1024u * 1024u;
constexpr uint32_t kMaxPatterns = 512;
constexpr uint32_t kMaxLength = 4096;

bool valid_block(uint8_t* block, uint32_t bytes) {
  const auto addr = reinterpret_cast<uintptr_t>(block);
  if (!block || (addr & 7u) || bytes > kMaxBytes) return false;
#if defined(HEX_UNIFIED_WASM)
  const auto* arena = hex::runtime::shared_scratch_arena();
  const auto base = reinterpret_cast<uintptr_t>(arena->base());
  return addr >= base && bytes <= arena->used() && addr - base <= arena->used() - bytes;
#elif defined(__wasm__)
  return uint64_t(addr) + bytes <= uint64_t(__builtin_wasm_memory_size(0)) * 65536u;
#else
  return true;
#endif
}

// Compiled from the live preset dictionary in rank-wasm.js. Only the ASCII
// Boolean preselection uses this grammar. The original regular expressions
// still own term extraction, overlap with exclusions and all Unicode text.
enum Flags : uint8_t { StartWord = 1, EndWord = 2, BoundaryRule = 4, SingleSeparator = 8 };
struct Pattern {
  uint32_t mask;
  uint8_t flags, left, right, forbidden_next;
  uint8_t bytes[32];
};
static_assert(sizeof(Pattern) == 40);

bool upper(uint8_t c) { return c >= 'A' && c <= 'Z'; }
bool lower(uint8_t c) { return c >= 'a' && c <= 'z'; }
bool digit(uint8_t c) { return c >= '0' && c <= '9'; }
bool word(uint8_t c) { return lower(c) || upper(c) || digit(c) || c == '_'; }
bool separator(uint8_t c) { return c == '_' || c == '-' || c == ' ' || (c >= 9 && c <= 13); }
uint8_t fold(uint8_t c) { return upper(c) ? c + 32 : c; }
uint32_t bucket(uint8_t first, uint8_t second) {
  return (first & 31u) * 32u + (second & 31u);
}

struct Index {
  uint16_t heads[1024];
  uint16_t next[kMaxPatterns];
  const Pattern* patterns;

  bool init(const Pattern* rules, uint32_t count) {
    patterns = rules;
    __builtin_memset(heads, 0, sizeof(heads));
    for (uint32_t i = 0; i < count; ++i) {
      const Pattern& p = rules[i];
      if (!p.mask || (p.mask & 0x80000000u) || p.flags >= 16 ||
          p.left < 2 || p.left + p.right > 32) return false;
      auto& head = heads[bucket(p.bytes[0], p.bytes[1])];
      next[i] = head;
      head = static_cast<uint16_t>(i + 1);
    }
    return true;
  }

  uint32_t scan(const uint8_t* text, uint32_t len, bool boundary_only, uint32_t& possible) const {
    uint32_t hits = 0;
    for (uint32_t i = 0; i + 1 < len; ++i) {
      auto link = heads[bucket(text[i], text[i + 1])];
      while (link) {
        const Pattern& p = patterns[link - 1];
        link = next[link - 1];
        if ((boundary_only && !(p.flags & BoundaryRule)) || i + p.left > len) continue;
        uint32_t j = 0;
        while (j < p.left && fold(text[i + j]) == p.bytes[j]) ++j;
        if (j < p.left) continue;
        // REG-RANK-MASK (tests/wasm-auto-rank.test.mjs): a mangled
        // "__ZN6Player7addCoinEi" can match only after owner/leaf
        // extraction. A literal head survives ASCII normalization but
        // its neighbours and suffix need not. Never reject on those.
        possible |= p.mask;
        if ((p.flags & StartWord) && i && word(text[i - 1])) continue;
        uint32_t pos = i + j;
        if (p.right) {
          while (pos < len && separator(text[pos])) {
            ++pos;
            if (p.flags & SingleSeparator) break;
          }
          if (pos + p.right > len) continue;
          for (; j < p.left + p.right && fold(text[pos]) == p.bytes[j]; ++j) ++pos;
          if (j < p.left + p.right) continue;
        }
        if (pos < len && (((p.flags & EndWord) && word(text[pos])) ||
            (p.forbidden_next && fold(text[pos]) == p.forbidden_next))) continue;
        hits |= p.mask;
      }
    }
    return hits;
  }
};

// Same ASCII boundary rule as splitAsciiIdentifier, without allocating a
// normalized JS string for every negative row.
uint32_t split_identifier(const uint8_t* text, uint32_t n, uint8_t* out) {
  uint32_t size = 0;
  for (uint32_t i = 0; i < n; ++i) {
    const uint8_t c = text[i];
    if (i && upper(c)) {
      const uint8_t prev = text[i - 1];
      if (lower(prev) || digit(prev) || (upper(prev) && i + 1 < n && lower(text[i + 1]))) {
        out[size++] = ' ';
      }
    }
    out[size++] = c == '_' ? ' ' : c;
  }
  return size;
}

struct Name {
  double score, direction, effective, role_weight, mutation_weight;
  uint64_t address, candidate;
  uint32_t flags, leaf_len, offset, length;
};
static_assert(sizeof(Name) == 72);

enum NameFlags : uint32_t { Stub = 16, Vendor = 32, Conflict = 64 };

void score_name(Name& row, bool wants_mutation) {
  const auto role = row.flags & 3u;
  const auto mutation = (row.flags >> 2) & 3u;
  const bool conflict = row.flags & Conflict;
  row.role_weight = (row.flags & Stub) ? 0.2 : role == 0 ? 0.4 : role == 2 && !conflict ? 1.6 : 1;
  row.mutation_weight = !conflict && role && wants_mutation
      ? (mutation == 2 ? 1.15 : mutation == 0 ? 0.95 : 1) : 1;
  row.effective = row.score * row.role_weight * row.mutation_weight * row.direction;
}

bool before(const Name& a, const Name& b, const uint16_t* text) {
  const auto vendor = Vendor | Conflict;
  if ((a.flags & vendor) != (b.flags & vendor)) return (a.flags & vendor) < (b.flags & vendor);
  if (a.effective != b.effective) return a.effective > b.effective;
  if ((a.flags & 3u) != (b.flags & 3u)) return (a.flags & 3u) > (b.flags & 3u);
  if ((a.flags & 12u) != (b.flags & 12u)) return (a.flags & 12u) > (b.flags & 12u);
  if (a.leaf_len != b.leaf_len) return a.leaf_len < b.leaf_len;
  if (a.length != b.length) return a.length < b.length;
  // JS orders names by UTF-16 code units, not UTF-8 byte order.
  for (uint32_t i = 0; i < a.length; ++i) {
    const auto l = text[a.offset + i], r = text[b.offset + i];
    if (l != r) return l < r;
  }
  if (a.candidate != b.candidate) return a.candidate < b.candidate;
  return a.address < b.address;
}

template <typename Less>
void stable_order(uint32_t* order, uint32_t count, Less less) {
  auto* scratch = order + count;
  auto* src = order;
  auto* dst = scratch;
  for (uint32_t width = 1; width < count; width *= 2) {
    for (uint32_t lo = 0; lo < count; lo += width * 2) {
      uint32_t mid = lo + width, hi = lo + width * 2;
      if (mid > count) mid = count;
      if (hi > count) hi = count;
      uint32_t a = lo, b = mid;
      for (uint32_t j = lo; j < hi; ++j) {
        const bool right = a == mid || (b < hi && less(src[b], src[a]));
        dst[j] = right ? src[b++] : src[a++];
      }
    }
    auto* tmp = src;
    src = dst;
    dst = tmp;
  }
  if (src != order) __builtin_memcpy(order, src, count * sizeof(uint32_t));
}

}  // namespace

// [patterns][rows of (byte length, reserved) -> (raw, normalized/possible)]
// [concatenated ASCII bytes]. High bytes require the Unicode JS path.
extern "C" HEX_WASM_EXPORT("hex_auto_match_goals")
HexStatus hex_auto_match_goals(uint8_t* block, uint32_t bytes, uint32_t patterns,
                               uint32_t count, uint32_t identifiers) {
  if (!valid_block(block, bytes) || !patterns || patterns > kMaxPatterns ||
      !count || count > 8192 || identifiers > 2) return HEX_ERR_INVALID_ARG;
  const uint32_t header = patterns * sizeof(Pattern) + count * 8;
  if (header > bytes) return HEX_ERR_INVALID_ARG;
  Index index;
  if (!index.init(reinterpret_cast<const Pattern*>(block), patterns)) return HEX_ERR_INVALID_ARG;
  auto* rows = reinterpret_cast<uint32_t*>(block + patterns * sizeof(Pattern));
  uint32_t cursor = header;
  uint8_t normalized[2 * kMaxLength];
  for (uint32_t i = 0; i < count; ++i) {
    const auto len = rows[2 * i];
    if (len > kMaxLength || len > bytes - cursor) return HEX_ERR_INVALID_ARG;
    const auto* text = block + cursor;
    cursor += len;
    uint8_t any = 0;
    for (uint32_t j = 0; j < len; ++j) any |= text[j];
    if (any & 128u) {
      rows[2 * i] = UINT32_MAX;
      rows[2 * i + 1] = 0;
      continue;
    }
    uint32_t possible = 0;
    const auto raw = index.scan(text, len, false, possible);
    uint32_t extra = possible & ~raw;
    if (identifiers && extra) {
      const auto n = split_identifier(text, len, normalized);
      extra = index.scan(normalized, n, identifiers == 1, possible) & ~raw;
    }
    rows[2 * i] = raw;
    rows[2 * i + 1] = extra;
  }
  return cursor == bytes ? HEX_OK : HEX_ERR_INVALID_ARG;
}

// [Name rows][permutation][merge workspace][UTF-16 names]. Stable ordering
// leaves same-address aliases in input order after all documented tie-breaks.
extern "C" HEX_WASM_EXPORT("hex_auto_rank_names")
HexStatus hex_auto_rank_names(uint8_t* block, uint32_t bytes, uint32_t count, uint32_t wants_mutation) {
  if (!valid_block(block, bytes) || !count || count > 16384 || wants_mutation > 1 ||
      bytes < count * 80 || (bytes & 1)) return HEX_ERR_INVALID_ARG;
  auto* rows = reinterpret_cast<Name*>(block);
  auto* order = reinterpret_cast<uint32_t*>(rows + count);
  auto* scratch = order + count;
  const auto* text = reinterpret_cast<const uint16_t*>(scratch + count);
  const uint32_t units = (bytes - count * 80) / 2;
  uint32_t cursor = 0;
  for (uint32_t i = 0; i < count; ++i) {
    auto& row = rows[i];
    if (row.offset != cursor || !row.length || row.length > units - cursor ||
        row.flags >= 128 || (row.flags & 3u) == 3u || (row.flags & 12u) == 12u ||
        !__builtin_isfinite(row.score) || !__builtin_isfinite(row.direction)) return HEX_ERR_INVALID_ARG;
    cursor += row.length;
    score_name(row, wants_mutation != 0);
    order[i] = i;
  }
  if (cursor != units) return HEX_ERR_INVALID_ARG;
  stable_order(order, count, [&](uint32_t a, uint32_t b) {
    return before(rows[a], rows[b], text);
  });
  return HEX_OK;
}

// Same stable order for matched strings, graph seeds, semantic candidates
// and display candidates. String rows have two additional sort keys.
extern "C" HEX_WASM_EXPORT("hex_auto_rank_candidates")
HexStatus hex_auto_rank_candidates(uint8_t* block, uint32_t bytes, uint32_t count, uint32_t strings) {
  if (!valid_block(block, bytes) || !count || count > kMaxBytes / 24 || strings > 1 ||
      bytes != count * (strings ? 40u : 24u)) return HEX_ERR_INVALID_ARG;
  struct Score { double value; uint64_t addr; };
  struct Label { double diagnostic; uint64_t length; };
  static_assert(sizeof(Score) == 16 && sizeof(Label) == 16);
  const auto* rows = reinterpret_cast<const Score*>(block);
  const auto* labels = reinterpret_cast<const Label*>(rows + count);
  auto* order = reinterpret_cast<uint32_t*>(block + bytes - count * 8);
  for (uint32_t i = 0; i < count; ++i) {
    if (!__builtin_isfinite(rows[i].value) || (strings && !__builtin_isfinite(labels[i].diagnostic))) {
      return HEX_ERR_INVALID_ARG;
    }
    order[i] = i;
  }
  stable_order(order, count, [&](uint32_t a, uint32_t b) {
    if (rows[a].value != rows[b].value) return rows[a].value > rows[b].value;
    if (strings) {
      if (labels[a].diagnostic != labels[b].diagnostic) return labels[a].diagnostic > labels[b].diagnostic;
      if (labels[a].length != labels[b].length) return labels[a].length < labels[b].length;
    }
    return rows[a].addr < rows[b].addr;
  });
  return HEX_OK;
}
