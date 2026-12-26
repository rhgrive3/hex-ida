#include "hex_abi.hpp"
#include "core/identity_engine.hpp"

#if defined(HEX_UNIFIED_WASM)
namespace hex::runtime { Arena* shared_scratch_arena(); }
#endif

namespace {
bool valid(const void* block, uint32_t size) {
  const uintptr_t addr = reinterpret_cast<uintptr_t>(block);
  if (!block || (addr & 7u) || size > 4u * 1024u * 1024u) return false;
#if defined(HEX_UNIFIED_WASM)
  const auto* arena = hex::runtime::shared_scratch_arena();
  const auto start = reinterpret_cast<uintptr_t>(arena->base());
  return addr >= start && size <= arena->used() && addr - start <= arena->used() - size;
#else
  return true;
#endif
}

struct Name {
  const uint8_t* s;
  uint32_t len;
  bool equal(Name other) const {
    if (len != other.len) return false;
    for (uint32_t i = 0; i < len; ++i) if (s[i] != other.s[i]) return false;
    return true;
  }
  template<size_t N> bool strip(const char (&text)[N], bool suffix = false) {
    if (len < N - 1) return false;
    const auto* at = s + (suffix ? len - (N - 1) : 0);
    for (size_t j = 0; j < N - 1; ++j) if (at[j] != text[j]) return false;
    len -= N - 1;
    if (!suffix) s += N - 1;
    return true;
  }
  // REG-HELPER-DECORATION: '__objc_retain' is not '_objc_retain'.
  // Each layer of verify-adapter and objc-runtime-helpers strips once.
  void normalize() {
    strip("imp.");
    strip("$stub", true);
    if (!strip("$stub", true)) strip("@plt", true);
    if (!strip("imp___stubs__") && !strip("imp___auth_stubs__") &&
        !strip("imp___objc_stubs__") && !strip("imp___got__") &&
        !strip("imp___auth_got__") && !strip("imp___la_symbol_ptr__") &&
        !strip("imp___nl_symbol_ptr__") && !strip("__imp_") && !strip("j_")) strip("stub.");
    strip("_");
  }
};
} // namespace

// The canonical helper dictionary and IDs come from objc-runtime-helpers.js.
// Each row holds a byte length, an ID and then its ASCII name padded to 4 bytes.
extern "C" HEX_WASM_EXPORT("hex_auto_helper_ids")
HexStatus hex_auto_helper_ids(uint32_t* rows, uint32_t bytes, uint32_t helpers, uint32_t count) {
  const bool sparse = (count & 0x80000000u) != 0;
  count &= 0x7fffffffu;
  if (!valid(rows, bytes) || !helpers || helpers > 64 || !count || count > 8192 ||
      bytes % 4) return HEX_ERR_INVALID_ARG;
  const uint32_t words = bytes / 4;
  Name names[64];
  uint32_t ids[64];
  uint32_t pos = 0, first = 0, hits = 0;
  for (uint32_t i = 0; i < helpers + count; i++) {
    if (words - pos < 2) return HEX_ERR_INVALID_ARG;
    const uint32_t len = rows[pos];
    if (len > 128 || len > (words - pos - 2) * 4) return HEX_ERR_INVALID_ARG;
    Name name{reinterpret_cast<uint8_t*>(rows + pos + 2), len};
    uint32_t& id = rows[pos + 1];
    if (i < helpers) {
      names[i] = name;
      ids[i] = id;
    } else {
      if (i == helpers) first = pos;
      id = 0;
      name.normalize();
      for (uint32_t j = 0; j < helpers; ++j) {
        if (name.equal(names[j])) { id = ids[j]; break; }
      }
      // REG-HELPER-SPARSE (tests/wasm-auto-evidence.test.mjs). Two
      // matching names can straddle a page. Keep both indices in order
      // so live address overrides still apply. Each consumed row frees
      // at least two words. Dictionary strings must survive all matches.
      if (sparse && id) {
        const auto match = id;
        rows[first + 2 * hits] = i - helpers;
        rows[first + 2 * hits + 1] = match;
        ++hits;
      }
    }
    pos += 2 + (len + 3) / 4;
  }
  if (pos != words) return HEX_ERR_INVALID_ARG;
  if (sparse) {
    __builtin_memmove(rows + 1, rows + first, 2 * hits * sizeof(uint32_t));
    rows[0] = hits;
  }
  return HEX_OK;
}

// Output matrix [class,goal] followed by rows containing the lambda flag,
// then two segment lists (outer and full). Segment headers give total tokens
// and distinct hits. Each hit has primary and secondary goal bitsets.
extern "C" HEX_WASM_EXPORT("hex_auto_rtti_scores")
HexStatus hex_auto_rtti_scores(uint8_t* block, uint32_t bytes, uint32_t count, uint32_t goals) {
  if (!valid(block, bytes) || !count || count > 4096 || !goals || goals > 32 ||
      bytes % 4 || count * goals * 8 > bytes) return HEX_ERR_INVALID_ARG;
  auto* scores = reinterpret_cast<double*>(block);
  const auto* data = reinterpret_cast<const uint32_t*>(block);
  uint32_t at = count * goals * 2;
  const uint32_t words = bytes / 4;
  for (uint32_t row = 0; row < count; ++row) {
    if (at == words || data[at] > 1) return HEX_ERR_INVALID_ARG;
    const bool lambda = data[at++] != 0;
    double best[2][32] = {};
    for (uint32_t list = 0; list < 2; list++) {
      if (at == words) return HEX_ERR_INVALID_ARG;
      const uint32_t segments = data[at++];
      for (uint32_t j = 0; j < segments; ++j) {
        if (words - at < 2) return HEX_ERR_INVALID_ARG;
        const uint32_t total = data[at++], hits = data[at++];
        if (!total || hits > total || hits > (words - at) / 2) return HEX_ERR_INVALID_ARG;
        uint32_t primary[32] = {}, secondary[32] = {};
        for (uint32_t k = 0; k < hits; ++k) {
          uint32_t p = data[at++], s = data[at++];
          while (p) { ++primary[__builtin_ctz(p)]; p &= p - 1; }
          while (s) { ++secondary[__builtin_ctz(s)]; s &= s - 1; }
        }
        for (uint32_t g = 0; g < goals; ++g) {
          const double score = primary[g] ? double(primary[g]) / total : double(secondary[g]) / total * 0.55;
          if (best[list][g] < score) best[list][g] = score;
        }
      }
    }
    for (uint32_t g = 0; g < goals; ++g) {
      const double score = best[0][g] > 0 ? best[0][g] : best[1][g] * 0.35;
      scores[row * goals + g] = lambda ? score * 0.35 : score;
    }
  }
  return at == words ? HEX_OK : HEX_ERR_INVALID_ARG;
}

// Fingerprint component values use FNV over UTF-8 bytes, unlike semantic
// identity which consumes UTF-16 code units. Output contains low/high pairs.
extern "C" HEX_WASM_EXPORT("hex_auto_fingerprint_texts")
HexStatus hex_auto_fingerprint_texts(uint32_t* block, uint32_t bytes, uint32_t count) {
  if (!valid(block, bytes) || !count || count > 8192 || bytes < count * 8)
    return HEX_ERR_INVALID_ARG;
  uint32_t offset = count * 8;
  const auto* data = reinterpret_cast<const uint8_t*>(block);
  for (uint32_t i = 0; i < count; ++i) {
    const uint32_t length = block[i * 2];
    if (length > bytes - offset) return HEX_ERR_INVALID_ARG;
    const uint64_t digest = hex_identity_fnv64_bytes(data + offset, length, HEX_FNV64_OFFSET_BASIS);
    block[i * 2] = static_cast<uint32_t>(digest);
    block[i * 2 + 1] = static_cast<uint32_t>(digest >> 32);
    offset += length;
  }
  return offset == bytes ? HEX_OK : HEX_ERR_INVALID_ARG;
}

namespace {
// Fingerprint schema v4 uses sorted JSON object keys. Stream the fixed
// sparse schema directly instead of building and sorting empty JS objects.
struct SparseDigest {
  uint64_t value = HEX_FNV64_OFFSET_BASIS;
  void bytes(const uint8_t* data, unsigned size) {
    value = hex_identity_fnv64_bytes(data,size,value);
  }
  template<unsigned N> void text(const char (&s)[N]) {
    bytes(reinterpret_cast<const uint8_t*>(s),N-1);
  }
  void component(bool present, uint64_t v) {
    if (!present) { text("null"); return; }
    uint8_t digits[18];
    digits[0]=digits[17]='"';
    for (unsigned i=16;i;--i,v>>=4) digits[i]="0123456789abcdef"[v&15];
    bytes(digits,18);
  }
};
}  // namespace

// [lengths of the three JSON scalars per symbol][UTF-8 scalar payloads].
// Only the values used by buildRecognitionState are admitted here.
extern "C" HEX_WASM_EXPORT("hex_auto_symbol_fingerprints")
HexStatus hex_auto_symbol_fingerprints(uint32_t* block,uint32_t bytes,uint32_t n) {
  if (!valid(block,bytes) || !n || n>8192 || bytes<12*n) return HEX_ERR_INVALID_ARG;
  auto* tail=reinterpret_cast<const uint8_t*>(block+3*n);
  unsigned left=bytes-12*n;
  for (unsigned i=0;i<n;++i) {
    auto* r=block+3*i;
    const unsigned cls=r[0], desc=r[1], size=r[2];
    if (uint64_t(cls)+desc+size>left || !size) return HEX_ERR_INVALID_ARG;
    SparseDigest objc,swift,hash;
    if (cls) {
      objc.text(R"({"categories":[],"class":)");
      objc.bytes(tail,cls);
      objc.text(R"(,"ivars":[],"messageSendProfile":[],"methodKind":null,"protocols":[],"selector":null,"selectors":[]})");
    }
    if (desc) {
      swift.text(R"({"conformances":[],"metadata":[],"metadataAccessors":[],"runtimeCalls":[],"typeDescriptor":)");
      swift.bytes(tail+cls,desc);
      swift.text(R"(,"vtableUsage":[],"witnessUsage":[]})");
    }
    if (cls || desc) {
      hash.text(R"({"architecture":"unknown","components":{"calls":null,"cfgHash":null,"constants":null,"imports":null,"instructionBagHash":null,"instructionSequenceHash":null)");
      hash.text(R"(,"normalizedBytesHash":null,"normalizedOperandBagHash":null,"normalizedOperandsHash":null,"objc":)");
      hash.component(cls!=0,objc.value);
      hash.text(R"(,"semanticHash":null,"strings":null,"swift":)");
      hash.component(desc!=0,swift.value);
      hash.text(R"(},"size":)");
      hash.bytes(tail+cls+desc,size);
      hash.text("}");
    }
    r[0]=uint32_t(hash.value); r[1]=uint32_t(hash.value>>32); r[2]=cls || desc;
    tail+=cls+desc+size;
    left-=cls+desc+size;
  }
  return left ? HEX_ERR_INVALID_ARG : HEX_OK;
}
