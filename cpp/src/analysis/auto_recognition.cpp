#include "hex_abi.hpp"

#if defined(HEX_UNIFIED_WASM)
namespace hex::runtime { Arena* shared_scratch_arena(); }
#endif

namespace {

enum Class : uint32_t { Application = 0, Runtime = 2, Generated = 5, Unknown = 6 };
enum Signal : uint32_t {
  Objc = 1, Swift = 2, Writes = 4, Fields = 8, Entry = 16, NoVendor = 32,
};

struct Row {
  uint32_t flags;
  uint32_t name_length;
  double confidence;
  double score;
};
static_assert(sizeof(Row) == 24);

// REG-RECOGNITION-BATCH (wasm-auto-recognition.test.mjs). The JS patterns
// match UTF-16 code units, with ASCII word boundaries and no Unicode flag.
// In particular 'thunk_' is not a word ending and 'j_' is case sensitive.
bool word(uint16_t c) {
  return (c >= 'a' && c <= 'z') || (c >= 'A' && c <= 'Z') ||
         (c >= '0' && c <= '9') || c == '_';
}

struct Name {
  const uint16_t* text;
  uint32_t size;

  template<size_t N>
  bool at(uint32_t pos, const char (&pattern)[N], bool fold = true) const {
    if (pos > size || size - pos < N - 1) return false;
    for (uint32_t j = 0; j < N - 1; ++j) {
      uint16_t c = text[pos + j];
      if (fold && c >= 'A' && c <= 'Z') c += 32;
      if (c != static_cast<uint8_t>(pattern[j])) return false;
    }
    return true;
  }

  bool swift_thunk() const {
    const uint32_t pos = text[0] == '_' ? 1u : 0u;
    if (size < pos + 4 || !at(pos, "$s", false) || text[size - 2] != 'T') return false;
    const uint16_t c = text[size - 1];
    if (c != 'a' && c != 'o' && c != 'W' && c != 'm') return false;
    for (uint32_t i = pos + 2; i + 2 < size; ++i) {
      const uint16_t u = text[i];
      if (u == 10 || u == 13 || u == 0x2028 || u == 0x2029) return false;
    }
    return true;
  }

  bool generated() const {
    if (!size) return false;
    if ((at(0, "outlined") && (size == 8 || !word(text[8]))) ||
        at(0, "__stub_helper") || at(0, "j_", false) ||
        at(0, "___cxx_global_var_init") || at(0, "il2cpp_codegen_") ||
        (size >= 4 && at(size - 4, "@plt")) || swift_thunk()) return true;
    for (uint32_t i = 0; i + 5 <= size; ++i) {
      if (at(i, "thunk") && (i == 0 || !word(text[i-1])) &&
          (i + 5 == size || !word(text[i+5]))) return true;
      if (at(i, "block_invoke") || at(i, "partial apply") ||
          at(i, "witness thunk") || at(i, "metadata accessor")) return true;
    }
    return false;
  }

  bool runtime() const {
    if (!size) return false;
    if (at(0, "std::", false) || at(0, "System.", false) ||
        at(0, "mscorlib.", false) || at(0, "UnityEngine.", false)) return true;
    uint32_t prefix = 0;
    while (prefix < size && text[prefix] == '_') ++prefix;
    if (prefix >= 1 && prefix <= 3 && at(prefix, "cxa_")) return true;
    if (prefix <= 2 && (at(prefix, "znst") || at(prefix, "zst"))) return true;
    return prefix <= 1 && (at(prefix, "objc_") || at(prefix, "swift_") ||
        at(prefix, "dyld_") || at(prefix, "pthread_") || at(prefix, "mono_") ||
        (at(prefix, "il2cpp_") && !at(prefix + 7, "codegen_")));
  }
};

void recognize(Row& row, Name name) {
  const uint32_t flags = row.flags;
  Class cls = Unknown;
  row.confidence = 0.35;
  if (name.generated()) {
    cls = Generated;
    row.confidence = 0.9;
  } else if (name.runtime()) {
    cls = Runtime;
    row.confidence = 0.88;
  } else {
    // Preserve JS addition order and its binary64 threshold at 0.38.
    double support = 0;
    if (flags & Objc) support += 0.24;
    if (flags & Swift) support += 0.24;
    if (flags & Writes) support += 0.16;
    if (flags & Entry) support += 0.16;
    if (flags & NoVendor) support += 0.14;
    if (support >= 0.38) {
      cls = Application;
      const double confidence = 0.5 + support / 2;
      row.confidence = confidence < 0.95 ? confidence : 0.95;
    }
  }
  double score = cls == Application ? 0.45 : cls == Unknown ? 0.2 : 0;
  if (flags & NoVendor) score += 0.12;
  if (flags & (Objc | Swift)) score += 0.1;
  if (flags & (Writes | Fields)) score += 0.12;
  if (flags & Entry) score += 0.08;
  if (cls == Generated) score -= 0.75;
  if (cls == Runtime) score -= 0.7;
  row.score = score <= 0 ? 0 : score > 1 ? 1 : score;
  row.flags = cls;
}
}  // namespace

// [rows][concatenated UTF-16 names]. Only primitive input fields cross this
// boundary. The caller owns the evidence strings and fingerprint objects.
extern "C" HEX_WASM_EXPORT("hex_auto_recognition")
HexStatus hex_auto_recognition(uint8_t* block, uint32_t bytes, uint32_t count) {
  const auto addr = reinterpret_cast<uintptr_t>(block);
  if (!addr || (addr & 7u) || !count || count > 8192 || bytes > 1048576u ||
      (bytes & 1u) || count * sizeof(Row) > bytes) return HEX_ERR_INVALID_ARG;
#if defined(HEX_UNIFIED_WASM)
  const auto* arena = hex::runtime::shared_scratch_arena();
  const auto base = reinterpret_cast<uintptr_t>(arena->base());
  if (addr < base || bytes > arena->used() || addr - base > arena->used() - bytes) return HEX_ERR_INVALID_ARG;
#elif defined(__wasm__)
  if (uint64_t(addr) + bytes > uint64_t(__builtin_wasm_memory_size(0)) * 65536u) return HEX_ERR_INVALID_ARG;
#endif
  auto* rows = reinterpret_cast<Row*>(block);
  auto* names = reinterpret_cast<const uint16_t*>(rows + count);
  uint32_t remaining = (bytes - count * sizeof(Row)) / 2;
  for (uint32_t i = 0; i < count; ++i) {
    const uint32_t n = rows[i].name_length;
    if (n > remaining || rows[i].flags > 63u) return HEX_ERR_INVALID_ARG;
    recognize(rows[i], {names, n});
    names += n;
    remaining -= n;
  }
  return remaining == 0 ? HEX_OK : HEX_ERR_INVALID_ARG;
}

// Input: symbol and window end addresses followed by UTF-16 symbol names.
// Word 2 stores owner count in the high half and UTF-16 length in the low
// half. Only a unique IMP owner may identify a class in a fingerprint.
// Output: nonnegative extent, Swift descriptor length and unique-owner flag.
extern "C" HEX_WASM_EXPORT("hex_auto_symbol_windows")
HexStatus hex_auto_symbol_windows(uint64_t* data, uint32_t bytes, uint32_t n) {
  const auto addr = reinterpret_cast<uintptr_t>(data);
  if (!addr || (addr & 7u) || !n || n > 8192 || bytes > 2097152u ||
      (bytes & 1u) || n*24 > bytes) return HEX_ERR_INVALID_ARG;
#if defined(HEX_UNIFIED_WASM)
  const auto* arena = hex::runtime::shared_scratch_arena();
  const auto base = reinterpret_cast<uintptr_t>(arena->base());
  if (addr < base || bytes > arena->used() || addr - base > arena->used() - bytes) return HEX_ERR_INVALID_ARG;
#elif defined(__wasm__)
  if (uint64_t(addr) + bytes > uint64_t(__builtin_wasm_memory_size(0)) * 65536u) return HEX_ERR_INVALID_ARG;
#endif
  const auto* p = reinterpret_cast<const uint16_t*>(data + 3*n);
  unsigned remaining = (bytes - n*24)/2;
  for (unsigned i=0; i<n; ++i) {
    auto* r = data+3*i;
    const unsigned len = unsigned(r[2]);
    if (len > remaining) return HEX_ERR_INVALID_ARG;
    r[2] = (r[2] >> 32) == 1;
    unsigned j = len;
    while (j && p[j-1] >= '0' && p[j-1] <= '9') --j;
    bool method = j < len && j > 9 && Name{p,len}.at(j-9,"::method_",false);
    for (unsigned k=0; method && k<j-9; ++k) {
      const auto c = p[k];
      if (c == 10 || c == 13 || c == 0x2028 || c == 0x2029) method = false;
    }
    r[0] = r[1] > r[0] ? r[1]-r[0] : 0;
    r[1] = method ? j-9 : 0;
    remaining -= len;
    p += len;
  }
  return remaining == 0 ? HEX_OK : HEX_ERR_INVALID_ARG;
}
