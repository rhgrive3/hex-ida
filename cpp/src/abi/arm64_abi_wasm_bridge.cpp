#include <stdbool.h>
#include <stddef.h>
#include <stdint.h>

#include "arm64_abi_classifier.hpp"
#include "hex_abi.hpp"

namespace {

using namespace hex::abi;

// ============================================================================
// Freestanding helpers (zero libc / zero STL / zero external imports)
// ============================================================================

inline char ascii_lower(char c) {
  return (c >= 'A' && c <= 'Z') ? static_cast<char>(c - 'A' + 'a') : c;
}

inline bool cstr_eq(const char* a, const char* b) {
  if (!a || !b) return false;
  size_t i = 0u;
  while (a[i] != '\0' && b[i] != '\0') {
    if (a[i] != b[i]) return false;
    ++i;
  }
  return a[i] == '\0' && b[i] == '\0';
}

inline bool cstr_eq_ci(const char* a, const char* b) {
  if (!a || !b) return false;
  size_t i = 0u;
  while (a[i] != '\0' && b[i] != '\0') {
    if (ascii_lower(a[i]) != ascii_lower(b[i])) return false;
    ++i;
  }
  return a[i] == '\0' && b[i] == '\0';
}

inline void mem_zero(void* dst, size_t n) {
  uint8_t* p = static_cast<uint8_t*>(dst);
  for (size_t i = 0u; i < n; ++i) p[i] = 0u;
}

// ============================================================================
// Freestanding arena-backed JSON DOM (stored in .bss, tiny stack footprint)
// ============================================================================

static constexpr uint32_t kMaxJsonNodes = 4096u;
static constexpr uint32_t kMaxStrPool = 32768u;
static constexpr uint32_t kMaxMembers = 256u;
static constexpr uint32_t kMaxPaddings = 64u;

struct JsonNode {
  enum Kind : uint8_t { NUL = 0, BOOL, NUM, STR, ARR, OBJ };
  Kind kind;
  bool bool_val;
  int64_t int_val;
  bool exact_int;
  const char* str_val;
  int32_t key_idx;      // For OBJ children: index of key string in str_pool? Stored in key_str
  const char* key_str;
  int32_t first_child;
  int32_t next_sibling;
};

struct BridgeWorkspace {
  JsonNode nodes[kMaxJsonNodes];
  uint32_t node_count;
  char str_pool[kMaxStrPool];
  uint32_t str_used;

  TypeDesc args[kMaxClassifierArgs];
  MemberDesc members[kMaxMembers];
  uint32_t member_count;
  PaddingSpan paddings[kMaxPaddings];
  uint32_t padding_count;

  CallPrototype proto;
  ClassifiedCallArgs call_args;
  ClassifiedReturn call_ret;
};

// One workspace per native thread or freestanding WASM instance. The entry
// point clears it before each request, and no node escapes serialization.
BridgeWorkspace& workspace() {
#if defined(__wasm__)
  static constinit BridgeWorkspace storage{};
#else
  static thread_local constinit BridgeWorkspace storage{};
#endif
  return storage;
}

const char* pool_alloc_str(const char* src, size_t len) {
  if (workspace().str_used + len + 1u > kMaxStrPool) return nullptr;
  char* dst = workspace().str_pool + workspace().str_used;
  for (size_t i = 0u; i < len; ++i) dst[i] = src[i];
  dst[len] = '\0';
  workspace().str_used += static_cast<uint32_t>(len + 1u);
  return dst;
}

int32_t alloc_node(JsonNode::Kind kind) {
  if (workspace().node_count >= kMaxJsonNodes) return -1;
  const int32_t idx = static_cast<int32_t>(workspace().node_count++);
  JsonNode& n = workspace().nodes[idx];
  n.kind = kind;
  n.bool_val = false;
  n.int_val = 0;
  n.exact_int = false;
  n.str_val = nullptr;
  n.key_idx = -1;
  n.key_str = nullptr;
  n.first_child = -1;
  n.next_sibling = -1;
  return idx;
}

class JsonReader {
 public:
  JsonReader(const char* buf, uint32_t len) : buf_(buf), len_(len), pos_(0u) {}

  int32_t parse() {
    skip_ws();
    // B10-003: "{}junk" is not a JSON document. Only trailing whitespace
    // is allowed (arm64-abi-wasm-js-conformance.test.mjs).
    const int32_t root = parse_value();
    skip_ws();
    return pos_ == len_ ? root : -1;
  }

 private:
  const char* buf_;
  uint32_t len_;
  uint32_t pos_;

  void skip_ws() {
    while (pos_ < len_) {
      const char c = buf_[pos_];
      if (c == ' ' || c == '\t' || c == '\n' || c == '\r') {
        ++pos_;
      } else {
        break;
      }
    }
  }

  bool match(const char* lit, uint32_t lit_len) {
    if (pos_ + lit_len > len_) return false;
    for (uint32_t i = 0u; i < lit_len; ++i) {
      if (buf_[pos_ + i] != lit[i]) return false;
    }
    pos_ += lit_len;
    return true;
  }

  const char* parse_string() {
    if (pos_ >= len_ || buf_[pos_] != '"') return nullptr;
    ++pos_;
    char tmp[1024];
    uint32_t tlen = 0u;
    while (pos_ < len_ && buf_[pos_] != '"') {
      char c = buf_[pos_++];
      if (c == '\\') {
        if (pos_ >= len_) return nullptr;
        const char esc = buf_[pos_++];
        switch (esc) {
          case '"': c = '"'; break;
          case '\\': c = '\\'; break;
          case '/': c = '/'; break;
          case 'n': c = '\n'; break;
          case 'r': c = '\r'; break;
          case 't': c = '\t'; break;
          case 'b': c = '\b'; break;
          case 'f': c = '\f'; break;
          // AUDIT-R2-D-03: no Unicode escape decoder in this bounded
          // reader. Refuse unsupported escapes instead of changing them.
          // Source-built ABI conformance covers the 1023-byte boundary.
          default: return nullptr;
        }
      } else if (static_cast<unsigned char>(c) < 0x20u) {
        return nullptr;
      }
      if (tlen + 1u >= sizeof(tmp)) return nullptr;
      tmp[tlen++] = c;
    }
    if (pos_ >= len_ || buf_[pos_] != '"') return nullptr;
    ++pos_;
    return pool_alloc_str(tmp, tlen);
  }

  int32_t parse_value(uint32_t depth = 0u) {
    skip_ws();
    if (pos_ >= len_) return -1;
    const char c = buf_[pos_];
    // MEM-001 (arm64-abi-wasm-js-conformance): the node budget alone
    // allows thousands of containers on the WASM call stack.
    if (depth >= 64u && (c == '{' || c == '[')) return -1;
    if (c == '{') return parse_obj(depth + 1u);
    if (c == '[') return parse_arr(depth + 1u);
    if (c == '"') {
      const char* s = parse_string();
      if (!s) return -1;
      const int32_t id = alloc_node(JsonNode::STR);
      if (id >= 0) workspace().nodes[id].str_val = s;
      return id;
    }
    if (c == 't' && match("true", 4u)) {
      const int32_t id = alloc_node(JsonNode::BOOL);
      if (id >= 0) workspace().nodes[id].bool_val = true;
      return id;
    }
    if (c == 'f' && match("false", 5u)) {
      const int32_t id = alloc_node(JsonNode::BOOL);
      if (id >= 0) workspace().nodes[id].bool_val = false;
      return id;
    }
    if (c == 'n' && match("null", 4u)) {
      return alloc_node(JsonNode::NUL);
    }
    return parse_number();
  }

  int32_t parse_number() {
    const auto digit = [&]() {
      return pos_ < len_ && buf_[pos_] >= '0' && buf_[pos_] <= '9';
    };
    bool neg = false;
    if (pos_ < len_ && buf_[pos_] == '-') { neg = true; ++pos_; }
    if (!digit()) return -1;
    // Track significant digits and trailing zeros without overflowing an integer
    // or converting to an imprecise floating-point number. Only exact safe
    // integers can authorize a physical layout dimension or member count.
    constexpr uint64_t kMaxSafe = 9007199254740991ULL;
    uint64_t prefix = 0u;
    uint32_t significant = 0u, last_nonzero = 0u, stored = 0u, fraction = 0u;
    auto consume_digit = [&]() {
      const uint32_t d = static_cast<uint32_t>(buf_[pos_++] - '0');
      if (significant || d) {
        ++significant;
        if (d) last_nonzero = significant;
        if (stored < 16u) { prefix = prefix * 10u + d; ++stored; }
      }
    };
    const bool leading_zero = buf_[pos_] == '0';
    consume_digit();
    if (leading_zero && digit()) return -1;
    while (digit()) consume_digit();
    if (pos_ < len_ && buf_[pos_] == '.') {
      ++pos_;
      if (!digit()) return -1;
      while (digit()) { consume_digit(); ++fraction; }
    }
    int64_t exponent = 0;
    if (pos_ < len_ && (buf_[pos_] == 'e' || buf_[pos_] == 'E')) {
      ++pos_;
      bool exponent_neg = false;
      if (pos_ < len_ && (buf_[pos_] == '+' || buf_[pos_] == '-')) {
        exponent_neg = buf_[pos_++] == '-';
      }
      if (!digit()) return -1;
      // An exponent larger than the input length plus the safe-integer width
      // cannot bring a nonzero coefficient into the exact safe range.
      const int64_t limit = static_cast<int64_t>(len_) + 32;
      while (digit()) {
        const int64_t d = buf_[pos_++] - '0';
        if (exponent < limit) {
          exponent = exponent * 10 + d;
          if (exponent > limit) exponent = limit;
        }
      }
      if (exponent_neg) exponent = -exponent;
    }
    const int32_t id = alloc_node(JsonNode::NUM);
    if (id < 0) return id;
    JsonNode& node = workspace().nodes[id];
    if (!last_nonzero) {
      node.exact_int = true;
      return id;
    }
    if (last_nonzero > 16u) return id;
    while (stored > last_nonzero) { prefix /= 10u; --stored; }
    const int64_t scale = exponent - static_cast<int64_t>(fraction) +
        static_cast<int64_t>(significant - last_nonzero);
    if (scale < 0 || scale > 15 || prefix > kMaxSafe) return id;
    for (int64_t i = 0; i < scale; ++i) {
      if (prefix > kMaxSafe / 10u) return id;
      prefix *= 10u;
    }
    node.int_val = neg ? -static_cast<int64_t>(prefix) : static_cast<int64_t>(prefix);
    node.exact_int = true;
    return id;
  }

  int32_t parse_arr(uint32_t depth) {
    ++pos_;  // '['
    const int32_t arr_id = alloc_node(JsonNode::ARR);
    if (arr_id < 0) return -1;
    skip_ws();
    if (pos_ < len_ && buf_[pos_] == ']') {
      ++pos_;
      return arr_id;
    }
    int32_t prev_child = -1;
    while (true) {
      const int32_t elem = parse_value(depth);
      if (elem < 0) return -1;
      if (prev_child < 0) {
        workspace().nodes[arr_id].first_child = elem;
      } else {
        workspace().nodes[prev_child].next_sibling = elem;
      }
      prev_child = elem;
      skip_ws();
      if (pos_ < len_ && buf_[pos_] == ',') {
        ++pos_;
      } else if (pos_ < len_ && buf_[pos_] == ']') {
        ++pos_;
        break;
      } else {
        return -1;
      }
    }
    return arr_id;
  }

  int32_t parse_obj(uint32_t depth) {
    ++pos_;  // '{'
    const int32_t obj_id = alloc_node(JsonNode::OBJ);
    if (obj_id < 0) return -1;
    skip_ws();
    if (pos_ < len_ && buf_[pos_] == '}') {
      ++pos_;
      return obj_id;
    }
    int32_t prev_child = -1;
    while (true) {
      skip_ws();
      const char* key = parse_string();
      if (!key) return -1;
      skip_ws();
      if (pos_ >= len_ || buf_[pos_] != ':') return -1;
      ++pos_;
      const int32_t val = parse_value(depth);
      if (val < 0) return -1;
      workspace().nodes[val].key_str = key;
      if (prev_child < 0) {
        workspace().nodes[obj_id].first_child = val;
      } else {
        workspace().nodes[prev_child].next_sibling = val;
      }
      prev_child = val;
      skip_ws();
      if (pos_ < len_ && buf_[pos_] == ',') {
        ++pos_;
      } else if (pos_ < len_ && buf_[pos_] == '}') {
        ++pos_;
        break;
      } else {
        return -1;
      }
    }
    return obj_id;
  }
};

int32_t obj_get(int32_t obj_id, const char* key) {
  if (obj_id < 0 || workspace().nodes[obj_id].kind != JsonNode::OBJ) return -1;
  int32_t c = workspace().nodes[obj_id].first_child;
  while (c >= 0) {
    if (workspace().nodes[c].key_str && cstr_eq(workspace().nodes[c].key_str, key)) return c;
    c = workspace().nodes[c].next_sibling;
  }
  return -1;
}

// #10047: Swift's top-level return descriptor uses the same shallow
// {...opts, ...input} precedence as the JS API, including layout and
// isAggregate. Share immutable descendants; copy only top-level links so
// the original JSON objects remain available for other boundary checks.
// Regression: arm64-abi-wasm-js-conformance.test.mjs.
int32_t merge_return_records(int32_t primary, int32_t defaults) {
  if (primary < 0) return defaults;
  if (defaults < 0) return primary;
  if (workspace().nodes[primary].first_child < 0) return defaults;
  if (workspace().nodes[defaults].first_child < 0) return primary;
  const int32_t result = alloc_node(JsonNode::OBJ);
  if (result < 0) return -1;
  int32_t tail = -1;
  const int32_t owners[] = {primary, defaults};
  for (int32_t owner : owners) {
    for (int32_t c = workspace().nodes[owner].first_child; c >= 0; c = workspace().nodes[c].next_sibling) {
      if (owner == defaults && obj_get(primary, workspace().nodes[c].key_str) >= 0) continue;
      const int32_t copy = alloc_node(workspace().nodes[c].kind);
      if (copy < 0) return -1;
      workspace().nodes[copy] = workspace().nodes[c];
      workspace().nodes[copy].next_sibling = -1;
      if (tail < 0) workspace().nodes[result].first_child = copy;
      else workspace().nodes[tail].next_sibling = copy;
      tail = copy;
    }
  }
  return result;
}

bool get_str(int32_t obj_id, const char* key, const char*& out) {
  const int32_t n = obj_get(obj_id, key);
  if (n >= 0 && workspace().nodes[n].kind == JsonNode::STR) {
    out = workspace().nodes[n].str_val;
    return true;
  }
  return false;
}

bool get_u32(int32_t obj_id, const char* key, uint32_t& out) {
  const int32_t n = obj_get(obj_id, key);
  if (n >= 0 && workspace().nodes[n].kind == JsonNode::NUM && workspace().nodes[n].exact_int &&
      workspace().nodes[n].int_val >= 0 && workspace().nodes[n].int_val <= 0xFFFFFFFFLL) {
    out = static_cast<uint32_t>(workspace().nodes[n].int_val);
    return true;
  }
  return false;
}

bool get_i32(int32_t obj_id, const char* key, int32_t& out) {
  const int32_t n = obj_get(obj_id, key);
  if (n >= 0 && workspace().nodes[n].kind == JsonNode::NUM && workspace().nodes[n].exact_int &&
      workspace().nodes[n].int_val >= -2147483648LL && workspace().nodes[n].int_val <= 2147483647LL) {
    out = static_cast<int32_t>(workspace().nodes[n].int_val);
    return true;
  }
  return false;
}

bool get_bool(int32_t obj_id, const char* key, bool& out) {
  const int32_t n = obj_get(obj_id, key);
  if (n >= 0 && workspace().nodes[n].kind == JsonNode::BOOL) {
    out = workspace().nodes[n].bool_val;
    return true;
  }
  return false;
}

TriBool get_tribool(int32_t obj_id, const char* key) {
  const int32_t n = obj_get(obj_id, key);
  if (n < 0) return TriBool::UNSET;
  if (workspace().nodes[n].kind == JsonNode::BOOL) {
    return workspace().nodes[n].bool_val ? TriBool::TRUE_VAL : TriBool::FALSE_VAL;
  }
  return TriBool::INVALID;
}

template <size_t N>
bool read_layout_u32(int32_t obj, const char* const (&keys)[N], uint32_t& out,
                     bool required, bool positive) {
  bool found = false;
  const int32_t nested = obj_get(obj, "layout");
  if (nested >= 0 && workspace().nodes[nested].kind != JsonNode::OBJ) return false;
  const int32_t owners[] = {obj, nested};
  for (int32_t owner : owners) {
    if (owner < 0) continue;
    for (const char* key : keys) {
      if (obj_get(owner, key) < 0) continue;
      uint32_t value = 0;
      if (!get_u32(owner, key, value) || (positive && value == 0u) ||
          (found && value != out)) return false;
      out = value;
      found = true;
    }
  }
  return found || !required;
}

constexpr const char* kLayoutBits[] = {"bits", "sizeBits", "widthBits"};
constexpr const char* kLayoutBytes[] = {"bytes", "sizeBytes", "length"};
constexpr const char* kLayoutOffset[] = {"byteOffset", "offsetBytes", "offset"};
constexpr const char* kLayoutAlign[] = {"alignment", "align", "alignmentBytes"};

bool read_padding_span(int32_t obj, PaddingSpan& span) {
  return workspace().nodes[obj].kind == JsonNode::OBJ &&
      read_layout_u32(obj, kLayoutOffset, span.byte_offset, true, false) &&
      read_layout_u32(obj, kLayoutBytes, span.bytes, true, true);
}

bool is_ascii_type_space(char c) {
  return c == ' ' || (c >= '\t' && c <= '\r');
}

// #9993: an explicit enum class hint (abiClass/class/kind) is integral and
// cannot occupy an FP/HFA lane, e.g. members [{type:'double',kind:'enum'}]
// under an HFA struct must classify partial (not v0,v1) in both profiles.
// 'enum\fResult' and '\fconst\fenum Result' also describe integral members
// (tests/abi/arm64-abi-wasm-js-conformance.test.mjs).
// Mirrors the JS explicitNonFpMember `^enum(?: |$)` anchor after stripping
// leading cvr qualifiers, so 'enumResult' is not an enum hint.
bool is_enum_class_hint(const char* hint) {
  if (!hint) return false;
  const char* p = hint;
  for (;;) {
    while (is_ascii_type_space(*p)) ++p;
    bool stripped = false;
    constexpr const char* quals[] = {"const", "volatile", "restrict"};
    for (const char* q : quals) {
      size_t i = 0u;
      while (q[i] != '\0' && ascii_lower(p[i]) == q[i]) ++i;
      if (q[i] == '\0' && is_ascii_type_space(p[i])) {
        p += i;
        stripped = true;
        break;
      }
    }
    if (!stripped) break;
  }
  if (!p[0] || !p[1] || !p[2] || !p[3]) return false;
  if (ascii_lower(p[0]) != 'e' || ascii_lower(p[1]) != 'n' || ascii_lower(p[2]) != 'u' ||
      ascii_lower(p[3]) != 'm') {
    return false;
  }
  const char after = p[4];
  return after == '\0' || is_ascii_type_space(after);
}

// #9993 B6eaK: nested member subtrees are materialized as sub_members
// (parse_members_array_rec pass 2) so the classifier flatten path allocates
// by homogeneous leaf count. Contradictions the scan finds on any descendant
// (defined below, after known_scalar_member_kind) additionally propagate to
// the enclosing member's explicit_non_fp for the classifier HFA gate.
bool member_subtree_has_fp_contradiction(int32_t obj, uint32_t depth);
bool member_subtree_has_nonvector_contradiction(int32_t obj, uint32_t depth);

bool same_layout_json(int32_t lhs, int32_t rhs, uint32_t depth, uint32_t& budget);

// Resolve a member's nested physical member list the way canonicalAggregate
// Layout's memberList does in JS: owners are the member, its layout chain,
// its returnAggregate alias and that alias's layout chain; a numeric count
// beside an array is only a consistency check. Conflicting alias spellings
// fail closed (same_layout_json), never by picking one silently.
bool find_nested_member_list(int32_t obj, int32_t& out_arr) {
  out_arr = -1;
  int64_t count_hint = -1;
  int32_t owners[32];
  uint32_t owner_count = 0u;
  owners[owner_count++] = obj;
  int32_t cur = obj;
  for (;;) {
    const int32_t lay = obj_get(cur, "layout");
    if (lay < 0 || workspace().nodes[lay].kind != JsonNode::OBJ) break;
    if (owner_count >= 32u) return false;
    owners[owner_count++] = lay;
    cur = lay;
  }
  const int32_t ret_agg = obj_get(obj, "returnAggregate");
  if (ret_agg >= 0 && workspace().nodes[ret_agg].kind == JsonNode::OBJ) {
    if (owner_count >= 32u) return false;
    owners[owner_count++] = ret_agg;
    cur = ret_agg;
    for (;;) {
      const int32_t lay = obj_get(cur, "layout");
      if (lay < 0 || workspace().nodes[lay].kind != JsonNode::OBJ) break;
      if (owner_count >= 32u) return false;
      owners[owner_count++] = lay;
      cur = lay;
    }
  } else if (ret_agg >= 0 && workspace().nodes[ret_agg].kind != JsonNode::BOOL &&
             workspace().nodes[ret_agg].kind != JsonNode::NUL) {
    return false;
  }
  constexpr const char* list_keys[] = {"members", "fields", "elements"};
  for (uint32_t o = 0u; o < owner_count; ++o) {
    for (const char* key : list_keys) {
      const int32_t id = obj_get(owners[o], key);
      if (id < 0) continue;
      const JsonNode& value = workspace().nodes[id];
      if (value.kind == JsonNode::NUM) {
        if (!value.exact_int || value.int_val < 0) return false;
        if (count_hint >= 0 && count_hint != value.int_val) return false;
        count_hint = value.int_val;
        continue;
      }
      if (value.kind != JsonNode::ARR) return false;
      if (out_arr < 0) {
        out_arr = id;
      } else if (out_arr != id) {
        uint32_t budget = kMaxJsonNodes;
        if (!same_layout_json(out_arr, id, 0u, budget)) return false;
      }
    }
  }
  if (out_arr >= 0 && count_hint >= 0) {
    uint32_t length = 0u;
    for (int32_t child = workspace().nodes[out_arr].first_child; child >= 0;
         child = workspace().nodes[child].next_sibling) {
      ++length;
    }
    if (count_hint != static_cast<int64_t>(length)) return false;
  }
  return true;
}


bool parse_members_array_rec(int32_t arr_id, const MemberDesc*& out_ptr,
                             uint32_t& out_count, uint32_t depth) {
  // Depth mirrors canonicalAggregateLayout (depth > 16 -> null) and the
  // classifier flatten bound (kMaxFlattenDepth = 16).
  if (depth > 16u) return false;
  if (arr_id < 0 || workspace().nodes[arr_id].kind != JsonNode::ARR) return false;
  const uint32_t start = workspace().member_count;
  uint32_t count = 0u;
  for (int32_t c = workspace().nodes[arr_id].first_child; c >= 0; c = workspace().nodes[c].next_sibling) {
    if (workspace().nodes[c].kind != JsonNode::OBJ || workspace().member_count >= kMaxMembers) {
      workspace().member_count = start;
      return false;
    }
    MemberDesc& md = workspace().members[workspace().member_count++];
    mem_zero(&md, sizeof(md));
    get_str(c, "type", md.type_name);
    // #9993: 'name' is the field name for ordinary members and must not
    // become the member type (an ordinary {name:'uint64_t'} field stays
    // FP by bits). Capture it separately; the classifier consults it only
    // for a proven complex parent, where legacy descriptors use name for
    // the unnamed component's type. A present 'type' (even empty) wins.
    get_str(c, "name", md.member_name);
    // Preserve explicit non-FP class evidence rather than losing it at the JSON boundary.
    constexpr const char* class_keys[] = {"abiClass", "class", "kind"};
    for (const char* key : class_keys) {
      const char* hint = nullptr;
      if (get_str(c, key, hint) && (cstr_eq_ci(hint, "integer") || cstr_eq_ci(hint, "pointer") ||
          cstr_eq_ci(hint, "ptr") || cstr_eq_ci(hint, "gp") || cstr_eq_ci(hint, "vector") ||
          cstr_eq_ci(hint, "hva") || is_enum_class_hint(hint))) {
        md.explicit_non_fp = true;
      }
      // #9993 nested HVA guard: kind:'vector'/'hva' above is non-FP but
      // correct HVA evidence, so it must not become a non-vector
      // contradiction. Enum/integer/pointer/gp hints do.
      if (get_str(c, key, hint) && (cstr_eq_ci(hint, "integer") || cstr_eq_ci(hint, "pointer") ||
          cstr_eq_ci(hint, "ptr") || cstr_eq_ci(hint, "gp") || is_enum_class_hint(hint))) {
        md.explicit_non_vector = true;
      }
    }
    if (!read_layout_u32(c, kLayoutBits, md.bits, true, true) ||
        !read_layout_u32(c, kLayoutBytes, md.bytes, false, true) ||
        !read_layout_u32(c, kLayoutOffset, md.byte_offset, true, false) ||
        !read_layout_u32(c, kLayoutAlign, md.alignment, false, true)) {
      workspace().member_count = start;
      return false;
    }
    // #9993 B6eaK (PRRT_kwDOTzQT387B6eaK): a contradiction on any nested
    // leaf (e.g. an inner struct holding {type:'double',kind:'enum'})
    // belongs to this member at the classifier boundary. Nested members
    // are materialized as sub_members in pass 2 below so the classifier
    // flattens by leaf count; this scan additionally propagates
    // container-node contradictions (which flatten ignores) onto the
    // enclosing member for the classifier's HFA gate. The scan never
    // consults the field `name`, so {name:'enum'} stays a valid ordinary
    // FP field. Failing input: outer members at offsets 0/8 with one
    // double leaf each, second leaf kind:'enum' -> partial.
    if (member_subtree_has_fp_contradiction(c, 0u)) md.explicit_non_fp = true;
    if (member_subtree_has_nonvector_contradiction(c, 0u)) md.explicit_non_vector = true;
    ++count;
  }
  if (!count) return false;
  // Pass 2: materialize each member's nested list as sub_members. Parsing a
  // whole level first keeps every level contiguous in the workspace, which
  // the classifier's pointer+count MemberDesc arrays require; nested levels
  // append after their parent level and are linked from the parent slots.
  uint32_t index = 0u;
  for (int32_t c = workspace().nodes[arr_id].first_child; c >= 0;
       c = workspace().nodes[c].next_sibling) {
    int32_t nested_arr = -1;
    if (!find_nested_member_list(c, nested_arr)) {
      workspace().member_count = start;
      return false;
    }
    if (nested_arr >= 0 && workspace().nodes[nested_arr].first_child >= 0) {
      const MemberDesc* sub_ptr = nullptr;
      uint32_t sub_count = 0u;
      if (!parse_members_array_rec(nested_arr, sub_ptr, sub_count, depth + 1u)) {
        workspace().member_count = start;
        return false;
      }
      workspace().members[start + index].sub_members = sub_ptr;
      workspace().members[start + index].sub_member_count = sub_count;
    }
    ++index;
  }
  out_ptr = workspace().members + start;
  out_count = count;
  return true;
}

bool parse_members_array(int32_t arr_id, const MemberDesc*& out_ptr, uint32_t& out_count) {
  return parse_members_array_rec(arr_id, out_ptr, out_count, 0u);
}

enum class ScalarMemberKind { Unknown, NonFp, F16, BF16, F32, F64 };

// Only reject explicit contradictions. This bridge does not have the type
// environment needed to resolve an arbitrary typedef in a layout descriptor.
ScalarMemberKind known_scalar_member_kind(const char* type) {
  if (!type) return ScalarMemberKind::Unknown;
  if (cstr_eq_ci(type, "__fp16") || cstr_eq_ci(type, "_Float16") ||
      cstr_eq_ci(type, "float16_t")) return ScalarMemberKind::F16;
  if (cstr_eq_ci(type, "__bf16") || cstr_eq_ci(type, "bfloat16_t")) return ScalarMemberKind::BF16;
  if (cstr_eq_ci(type, "float") || cstr_eq_ci(type, "_Float32") ||
      cstr_eq_ci(type, "float32_t")) return ScalarMemberKind::F32;
  if (cstr_eq_ci(type, "double") || cstr_eq_ci(type, "_Float64") ||
      cstr_eq_ci(type, "float64_t")) return ScalarMemberKind::F64;
  constexpr const char* nonfp[] = {
      "bool", "char", "short", "int", "unsigned", "unsigned int", "long", "unsigned long",
      "long long", "unsigned long long", "int8_t", "uint8_t", "int16_t", "uint16_t",
      "int32_t", "uint32_t", "int64_t", "uint64_t", "__int128", "unsigned __int128",
  };
  for (const char* n : nonfp) {
    if (cstr_eq_ci(type, n)) return ScalarMemberKind::NonFp;
  }
  for (const char* p = type; *p; ++p) {
    if (*p == '*') return ScalarMemberKind::NonFp;
  }
  return ScalarMemberKind::Unknown;
}

// #9993 B6eaK: walk a member's nested member lists (members/fields/
// elements on the member or its layout/returnAggregate alias, mirroring
// canonicalAggregateLayout memberList in JS) and report any node whose
// explicit evidence contradicts an FP/HFA lane: a non-FP class hint, an
// enum type spelling, a known integer/pointer type, or an FP spelling
// whose width contradicts its proven bits (a nested node with no proven
// bits cannot prove an FP leaf either). The field `name` is deliberately
// never read: {name:'enum'} or {name:'uint64_t'} with a double (or
// absent) type is an ordinary FP field and must stay valid. The result
// propagates to the enclosing top-level MemberDesc::explicit_non_fp in
// parse_members_array_rec. Nested leaves are also materialized as
// sub_members there; the scan covers container-node contradictions
// flatten itself ignores.
bool member_subtree_has_fp_contradiction(int32_t obj, uint32_t depth) {
  if (obj < 0 || workspace().nodes[obj].kind != JsonNode::OBJ) return true;
  if (depth > 32u) return true;
  constexpr const char* class_keys[] = {"abiClass", "class", "kind"};
  for (const char* key : class_keys) {
    const char* hint = nullptr;
    if (get_str(obj, key, hint) && (cstr_eq_ci(hint, "integer") || cstr_eq_ci(hint, "pointer") ||
        cstr_eq_ci(hint, "ptr") || cstr_eq_ci(hint, "gp") || cstr_eq_ci(hint, "vector") ||
        cstr_eq_ci(hint, "hva") || is_enum_class_hint(hint))) {
      return true;
    }
  }
  const char* type = nullptr;
  const bool has_type = get_str(obj, "type", type);
  if (has_type && is_enum_class_hint(type)) return true;
  // Strip leading cvr qualifiers so 'const float' / 'const uint64_t' read
  // as the scalar lane they spell in JS (known_scalar_member_kind itself
  // compares whole spellings, matching the bridge's existing top-level
  // HFA loop vocabulary).
  const char* scalar_type = has_type ? type : nullptr;
  if (scalar_type) {
    for (;;) {
      while (*scalar_type == ' ' || *scalar_type == '\t' || *scalar_type == '\n' ||
             *scalar_type == '\r') {
        ++scalar_type;
      }
      bool stripped = false;
      constexpr const char* quals[] = {"const", "volatile", "restrict"};
      for (const char* q : quals) {
        size_t i = 0u;
        while (q[i] != '\0' && ascii_lower(scalar_type[i]) == q[i]) ++i;
        if (q[i] == '\0' && (scalar_type[i] == ' ' || scalar_type[i] == '\t' ||
                             scalar_type[i] == '\n' || scalar_type[i] == '\r')) {
          scalar_type += i;
          stripped = true;
          break;
        }
      }
      if (!stripped) break;
    }
  }
  const ScalarMemberKind scalar_kind = known_scalar_member_kind(scalar_type);
  if (scalar_kind == ScalarMemberKind::NonFp) return true;
  if (scalar_kind != ScalarMemberKind::Unknown) {
    const uint32_t lane_bits = scalar_kind == ScalarMemberKind::F64 ? 64u
        : scalar_kind == ScalarMemberKind::F32 ? 32u : 16u;
    uint32_t bits = 0u;
    if (!read_layout_u32(obj, kLayoutBits, bits, false, true) || bits != lane_bits) return true;
  }
  const int32_t layout = obj_get(obj, "layout");
  const int32_t ret_agg = obj_get(obj, "returnAggregate");
  const int32_t owners[] = {obj,
                            layout >= 0 && workspace().nodes[layout].kind == JsonNode::OBJ ? layout : -1,
                            ret_agg >= 0 && workspace().nodes[ret_agg].kind == JsonNode::OBJ ? ret_agg : -1};
  constexpr const char* list_keys[] = {"members", "fields", "elements"};
  for (int32_t owner : owners) {
    if (owner < 0) continue;
    // A returnAggregate/layout owner may itself carry a nested layout alias.
    const int32_t sub_owners[] = {owner, obj_get(owner, "layout")};
    for (int32_t sub_owner : sub_owners) {
      if (sub_owner < 0 || workspace().nodes[sub_owner].kind != JsonNode::OBJ) continue;
      for (const char* key : list_keys) {
        const int32_t arr = obj_get(sub_owner, key);
        if (arr < 0 || workspace().nodes[arr].kind != JsonNode::ARR) continue;
        for (int32_t child = workspace().nodes[arr].first_child; child >= 0;
             child = workspace().nodes[child].next_sibling) {
          if (member_subtree_has_fp_contradiction(child, depth + 1u)) return true;
        }
      }
    }
  }
  return false;
}

// #9993 nested HVA guard: like member_subtree_has_fp_contradiction, but
// for vector lanes. Report any node whose explicit evidence contradicts
// a short-vector lane: an enum/integer/pointer/gp class hint, an enum
// type spelling, or a known scalar type (FP or integer -- e.g. a
// uint64_t leaf sized 128 bits, or double leaves under hva:true, both
// exact-baseline hva-unproven). kind:'vector'/'hva' hints are correct
// HVA evidence and never contradict here; the field `name` is never
// read. The result propagates to the enclosing member's
// explicit_non_vector, which only the classifier's nested flatten path
// consults, leaving flat legacy HVA acceptance unchanged.
bool member_subtree_has_nonvector_contradiction(int32_t obj, uint32_t depth) {
  if (obj < 0 || workspace().nodes[obj].kind != JsonNode::OBJ) return true;
  if (depth > 32u) return true;
  constexpr const char* class_keys[] = {"abiClass", "class", "kind"};
  for (const char* key : class_keys) {
    const char* hint = nullptr;
    if (get_str(obj, key, hint) && (cstr_eq_ci(hint, "integer") || cstr_eq_ci(hint, "pointer") ||
        cstr_eq_ci(hint, "ptr") || cstr_eq_ci(hint, "gp") || is_enum_class_hint(hint))) {
      return true;
    }
  }
  const char* type = nullptr;
  const bool has_type = get_str(obj, "type", type);
  if (has_type && is_enum_class_hint(type)) return true;
  const char* scalar_type = has_type ? type : nullptr;
  if (scalar_type) {
    for (;;) {
      while (*scalar_type == ' ' || *scalar_type == '\t' || *scalar_type == '\n' ||
             *scalar_type == '\r') {
        ++scalar_type;
      }
      bool stripped = false;
      constexpr const char* quals[] = {"const", "volatile", "restrict"};
      for (const char* q : quals) {
        size_t i = 0u;
        while (q[i] != '\0' && ascii_lower(scalar_type[i]) == q[i]) ++i;
        if (q[i] == '\0' && (scalar_type[i] == ' ' || scalar_type[i] == '\t' ||
                             scalar_type[i] == '\n' || scalar_type[i] == '\r')) {
          scalar_type += i;
          stripped = true;
          break;
        }
      }
      if (!stripped) break;
    }
  }
  if (known_scalar_member_kind(scalar_type) != ScalarMemberKind::Unknown) return true;
  if (scalar_type) {
    constexpr const char* extra_scalars[] = {
        "long double", "_Float128", "__float128", "float128_t", "f128", "binary128",
        "signed", "signed char", "unsigned char", "signed short", "unsigned short",
        "signed short int", "unsigned short int", "signed int", "signed long",
        "signed long long", "_Bool",
    };
    for (const char* extra : extra_scalars) {
      if (cstr_eq_ci(scalar_type, extra)) return true;
    }
  }
  const int32_t layout = obj_get(obj, "layout");
  const int32_t ret_agg = obj_get(obj, "returnAggregate");
  const int32_t owners[] = {obj,
                            layout >= 0 && workspace().nodes[layout].kind == JsonNode::OBJ ? layout : -1,
                            ret_agg >= 0 && workspace().nodes[ret_agg].kind == JsonNode::OBJ ? ret_agg : -1};
  constexpr const char* list_keys[] = {"members", "fields", "elements"};
  for (int32_t owner : owners) {
    if (owner < 0) continue;
    const int32_t sub_owners[] = {owner, obj_get(owner, "layout")};
    for (int32_t sub_owner : sub_owners) {
      if (sub_owner < 0 || workspace().nodes[sub_owner].kind != JsonNode::OBJ) continue;
      for (const char* key : list_keys) {
        const int32_t arr = obj_get(sub_owner, key);
        if (arr < 0 || workspace().nodes[arr].kind != JsonNode::ARR) continue;
        for (int32_t child = workspace().nodes[arr].first_child; child >= 0;
             child = workspace().nodes[child].next_sibling) {
          if (member_subtree_has_nonvector_contradiction(child, depth + 1u)) return true;
        }
      }
    }
  }
  return false;
}

// Compare alternate layout spellings structurally. Object key order is irrelevant,
// array order is physical member order. Bound work and fail closed on ambiguity.
bool same_layout_json(int32_t lhs, int32_t rhs, uint32_t depth, uint32_t& budget) {
  if (!budget || depth > 32u || lhs < 0 || rhs < 0) return false;
  --budget;
  const JsonNode& a = workspace().nodes[lhs];
  const JsonNode& b = workspace().nodes[rhs];
  if (a.kind != b.kind) return false;
  switch (a.kind) {
    case JsonNode::NUL: return true;
    case JsonNode::BOOL: return a.bool_val == b.bool_val;
    case JsonNode::NUM: return a.exact_int && b.exact_int && a.int_val == b.int_val;
    case JsonNode::STR: return cstr_eq(a.str_val, b.str_val);
    case JsonNode::ARR: {
      int32_t x = a.first_child, y = b.first_child;
      while (x >= 0 && y >= 0) {
        if (!same_layout_json(x, y, depth + 1u, budget)) return false;
        x = workspace().nodes[x].next_sibling;
        y = workspace().nodes[y].next_sibling;
      }
      return x < 0 && y < 0;
    }
    case JsonNode::OBJ: {
      uint32_t count_a = 0u, count_b = 0u;
      for (int32_t x = a.first_child; x >= 0; x = workspace().nodes[x].next_sibling) {
        const char* key = workspace().nodes[x].key_str;
        if (!key || obj_get(lhs, key) != x) return false;
        if (!same_layout_json(x, obj_get(rhs, key), depth + 1u, budget)) return false;
        ++count_a;
      }
      for (int32_t y = b.first_child; y >= 0; y = workspace().nodes[y].next_sibling) {
        const char* key = workspace().nodes[y].key_str;
        if (!key || obj_get(rhs, key) != y) return false;
        ++count_b;
      }
      return count_a == count_b;
    }
  }
  return false;
}

// AAPCS64's direct alignment aliases take precedence over nested aliases.
// When only a nested descriptor supplies alignment, all supplied nested
// values must agree; otherwise placement is not proven.
bool read_parent_layout_alignment(int32_t proto, int32_t aggregate, uint32_t& alignment) {
  constexpr const char* aliases[] = {"alignment", "align", "alignmentBytes"};
  auto read_align = [&](int32_t owner, const char* key, uint32_t& v) {
    return get_u32(owner, key, v) && v != 0u && (v & (v - 1u)) == 0u;
  };
  for (const char* key : aliases) {
    if (obj_get(proto, key) >= 0) return read_align(proto, key, alignment);
  }
  const int32_t owners[] = {obj_get(proto, "layout"), aggregate, obj_get(aggregate, "layout")};
  for (int32_t owner : owners) {
    if (owner < 0 || owner == proto || workspace().nodes[owner].kind != JsonNode::OBJ) continue;
    for (const char* key : aliases) {
      if (obj_get(owner, key) < 0) continue;
      uint32_t v = 0u;
      if (!read_align(owner, key, v) || (alignment != 0u && alignment != v)) return false;
      alignment = v;
    }
  }
  return true;
}

// A returnAggregate record is an alternative spelling of physical return
// evidence, not authority to replace a conflicting top-level width/layout.
void read_structured_return_layout(int32_t proto, int32_t aggregate, TypeDesc& d) {
  d.has_layout = true;
  bool consistent = workspace().nodes[aggregate].kind == JsonNode::OBJ &&
      read_parent_layout_alignment(proto, aggregate, d.alignment);
  int32_t members = -1;
  int32_t padding = -1;
  int64_t member_count_hint = -1;
  const int32_t owners[] = {proto, obj_get(proto, "layout"), aggregate, obj_get(aggregate, "layout")};
  for (int32_t owner : owners) {
    if (owner < 0) continue;
    if (workspace().nodes[owner].kind != JsonNode::OBJ) {
      consistent = false;
      continue;
    }
    auto merge_size = [&](const char* key, uint32_t& dest) {
      if (obj_get(owner, key) < 0) return;
      uint32_t v = 0;
      if (!get_u32(owner, key, v) || v == 0u || (dest != 0u && dest != v)) {
        consistent = false;
      } else {
        dest = v;
      }
    };
    merge_size("bits", d.bits);
    merge_size("sizeBits", d.bits);
    merge_size("returnBits", d.bits);
    merge_size("bytes", d.bytes);
    merge_size("sizeBytes", d.bytes);
    merge_size("elementBits", d.element_bits);
    auto merge_flag = [&](const char* key, TriBool& dest) {
      const TriBool flag = get_tribool(owner, key);
      if (flag == TriBool::UNSET) return;
      if (flag == TriBool::INVALID || (dest != TriBool::UNSET && dest != flag)) {
        consistent = false;
      } else {
        dest = flag;
      }
    };
    merge_flag("hfa", d.is_hfa);
    merge_flag("hva", d.is_hva);
    auto choose_list = [&](const char* key, int32_t& dest, bool allow_count) {
      const int32_t id = obj_get(owner, key);
      if (id < 0) return;
      const JsonNode& value = workspace().nodes[id];
      if (allow_count && value.kind == JsonNode::NUM && value.exact_int && value.int_val >= 0) {
        if (member_count_hint >= 0 && member_count_hint != value.int_val) consistent = false;
        member_count_hint = value.int_val;
        return;
      }
      if (value.kind != JsonNode::ARR) {
        consistent = false;
      } else if (dest < 0) {
        dest = id;
      } else {
        uint32_t budget = kMaxJsonNodes;
        if (!same_layout_json(dest, id, 0u, budget)) consistent = false;
      }
    };
    choose_list("members", members, true);
    choose_list("fields", members, true);
    choose_list("elements", members, true);
    choose_list("padding", padding, false);
    choose_list("paddings", padding, false);
    choose_list("paddingBytes", padding, false);
  }
  if (!consistent || !parse_members_array(members, d.members, d.member_count)) return;
  if (member_count_hint >= 0 && member_count_hint != static_cast<int64_t>(d.member_count)) {
    d.members = nullptr;
    d.member_count = 0u;
    return;
  }
  const bool hfa = d.is_hfa == TriBool::TRUE_VAL || cstr_eq_ci(d.abi_class_hint, "hfa") ||
                   cstr_eq_ci(d.abi_class_hint, "homogeneous");
  if (hfa) {
    ScalarMemberKind first = ScalarMemberKind::Unknown;
    for (uint32_t i = 0u; i < d.member_count; ++i) {
      const ScalarMemberKind kind = known_scalar_member_kind(d.members[i].type_name);
      if (kind == ScalarMemberKind::Unknown) continue;
      if (kind == ScalarMemberKind::NonFp || (first != ScalarMemberKind::Unknown && first != kind)) {
        d.members = nullptr;
        d.member_count = 0u;
        return;
      }
      first = kind;
    }
  }
  if (padding < 0) return;
  const uint32_t start = workspace().padding_count;
  for (int32_t c = workspace().nodes[padding].first_child; c >= 0; c = workspace().nodes[c].next_sibling) {
    if (workspace().nodes[c].kind != JsonNode::OBJ || workspace().padding_count >= kMaxPaddings) {
      d.members = nullptr;
      d.member_count = 0u;
      return;
    }
    PaddingSpan& span = workspace().paddings[workspace().padding_count++];
    span = {};
    if (!read_padding_span(c, span)) {
      workspace().padding_count = start;
      d.members = nullptr;
      d.member_count = 0u;
      return;
    }
  }
  d.padding = workspace().paddings + start;
  d.padding_count = workspace().padding_count - start;
}

// Match Swift's affirmative nontrivial evidence; false triviality also
// means indirect. Do not let an unrelated false hint erase a true one.
bool has_nontrivial_return_hint(int32_t obj) {
  if (obj < 0 || workspace().nodes[obj].kind != JsonNode::OBJ) return false;
  bool value = false;
  constexpr const char* nontrivial[] = {"returnNonTrivialForCalls", "nonTrivialForCalls", "nonTrivial"};
  for (const char* key : nontrivial) {
    if (get_bool(obj, key, value) && value) return true;
  }
  constexpr const char* trivial[] = {"returnTrivialForCalls", "trivialForCalls"};
  for (const char* key : trivial) {
    if (get_bool(obj, key, value) && !value) return true;
  }
  return false;
}
TypeDesc parse_type_desc(int32_t obj_id, bool is_return) {
  TypeDesc d{};
  if (obj_id < 0 || workspace().nodes[obj_id].kind != JsonNode::OBJ) return d;

  if (is_return) {
    // #10047: layout-free double _Complex with sizeBits=128 and memberCount=3
    // is unproven in JS, even when a member hint is null or zero. Retain
    // presence rather than numeric value; the layout-free return path alone
    // consumes it. Regression: arm64-abi-wasm-js-conformance.test.mjs.
    constexpr const char* kMemberMetadata[] = {"members", "fields", "elements",
        "memberCount", "count", "elementBits", "memberBits", "returnElementBits",
        "hfaCount", "hvaCount"};
    for (const char* key : kMemberMetadata) {
      if (obj_get(obj_id, key) >= 0) d.complex_return_member_metadata_present = true;
    }
    if (!get_str(obj_id, "returnType", d.type_name)) {
      if (!get_str(obj_id, "ret", d.type_name)) get_str(obj_id, "result", d.type_name);
    }
    if (!get_str(obj_id, "returnClass", d.abi_class_hint)) {
      if (!get_str(obj_id, "abiClass", d.abi_class_hint)) get_str(obj_id, "resultClass", d.abi_class_hint);
    }
    if (!get_u32(obj_id, "returnBits", d.bits)) get_u32(obj_id, "bits", d.bits);
    get_bool(obj_id, "void", d.is_void);
    get_bool(obj_id, "returnsValue", d.returns_value);
  } else {
    if (!get_str(obj_id, "type", d.type_name)) get_str(obj_id, "name", d.type_name);
    if (!get_str(obj_id, "abiClass", d.abi_class_hint)) {
      if (!get_str(obj_id, "class", d.abi_class_hint)) get_str(obj_id, "kind", d.abi_class_hint);
    }
    if (!get_u32(obj_id, "bits", d.bits)) get_u32(obj_id, "sizeBits", d.bits);
  }

  if (get_u32(obj_id, "bytes", d.bytes) || get_u32(obj_id, "sizeBytes", d.bytes)) {
    d.has_explicit_bytes = true;
  }
  if (!get_u32(obj_id, "alignment", d.alignment)) {
    if (!get_u32(obj_id, "align", d.alignment)) get_u32(obj_id, "alignmentBytes", d.alignment);
  }
  if (!get_u32(obj_id, "elementBits", d.element_bits)) get_u32(obj_id, "memberBits", d.element_bits);

  d.is_pointer = get_tribool(obj_id, "pointer");
  if (d.is_pointer == TriBool::UNSET) d.is_pointer = get_tribool(obj_id, "isPointer");
  d.is_signed = get_tribool(obj_id, "signed");
  d.is_vector = get_tribool(obj_id, "vector");
  d.is_hfa = get_tribool(obj_id, "hfa");
  d.is_hva = get_tribool(obj_id, "hva");
  d.is_aggregate = get_tribool(obj_id, "aggregate");
  if (d.is_aggregate == TriBool::UNSET) d.is_aggregate = get_tribool(obj_id, "isAggregate");

  bool tmp_bool = false;
  if (get_bool(obj_id, "variadic", tmp_bool) && tmp_bool) d.variadic_param = true;
  if (get_bool(obj_id, "unnamed", tmp_bool) && tmp_bool) d.variadic_param = true;
  if (get_bool(obj_id, "named", tmp_bool) && !tmp_bool) d.variadic_param = true;
  if (get_bool(obj_id, "indirectResult", tmp_bool)) d.indirect_result = tmp_bool;
  if (get_bool(obj_id, "mayContainPointers", tmp_bool) && tmp_bool) d.may_contain_pointers = true;
  if (get_bool(obj_id, "containsPointers", tmp_bool) && tmp_bool) d.may_contain_pointers = true;
  if ((get_bool(obj_id, "swiftSelf", tmp_bool) && tmp_bool) ||
      (get_bool(obj_id, "swiftself", tmp_bool) && tmp_bool)) {
    d.swift_role = SwiftParamRole::SWIFT_SELF;
  } else if ((get_bool(obj_id, "swiftError", tmp_bool) && tmp_bool) ||
             (get_bool(obj_id, "swifterror", tmp_bool) && tmp_bool)) {
    d.swift_role = SwiftParamRole::SWIFT_ERROR;
  } else if ((get_bool(obj_id, "swiftAsync", tmp_bool) && tmp_bool) ||
             (get_bool(obj_id, "swiftasync", tmp_bool) && tmp_bool)) {
    d.swift_role = SwiftParamRole::SWIFT_ASYNC;
  } else {
    const char* role_str = nullptr;
    if (!get_str(obj_id, "swiftRole", role_str)) role_str = d.abi_class_hint;
    if (role_str) {
      if (cstr_eq_ci(role_str, "swiftself") || cstr_eq_ci(role_str, "swift-self") || cstr_eq_ci(role_str, "self")) {
        d.swift_role = SwiftParamRole::SWIFT_SELF;
      } else if (cstr_eq_ci(role_str, "swifterror") || cstr_eq_ci(role_str, "swift-error") || cstr_eq_ci(role_str, "error")) {
        d.swift_role = SwiftParamRole::SWIFT_ERROR;
      } else if (cstr_eq_ci(role_str, "swiftasync") || cstr_eq_ci(role_str, "swift-async") || cstr_eq_ci(role_str, "async")) {
        d.swift_role = SwiftParamRole::SWIFT_ASYNC;
      }
    }
  }

  const int32_t aggregate = is_return ? obj_get(obj_id, "returnAggregate") : -1;
  if (is_return) d.non_trivial_for_calls = has_nontrivial_return_hint(obj_id) || has_nontrivial_return_hint(aggregate);
  if (aggregate >= 0 && workspace().nodes[aggregate].kind != JsonNode::BOOL &&
      workspace().nodes[aggregate].kind != JsonNode::NUL) {
    // A structured result layout takes precedence over generic pointer
    // keywords in its name, even without a separate aggregate flag.
    // Explicit pointer metadata still takes precedence in the classifier.
    if (workspace().nodes[aggregate].kind == JsonNode::OBJ) d.is_aggregate = TriBool::TRUE_VAL;
    read_structured_return_layout(obj_id, aggregate, d);
    return d;
  }

  // Legacy top-level member descriptors are supported by the JS API. Merge
  // them with any nested layout, rejecting conflicting evidence.
  if (obj_get(obj_id, "members") >= 0 || obj_get(obj_id, "fields") >= 0 ||
      obj_get(obj_id, "elements") >= 0 || obj_get(obj_id, "padding") >= 0 ||
      obj_get(obj_id, "paddings") >= 0 || obj_get(obj_id, "paddingBytes") >= 0) {
    read_structured_return_layout(obj_id, obj_id, d);
    return d;
  }
  const int32_t lay = obj_get(obj_id, "layout");
  if (lay >= 0 && workspace().nodes[lay].kind == JsonNode::OBJ) {
    d.has_layout = true;
    if (!read_parent_layout_alignment(obj_id, obj_id, d.alignment)) return d;
    if (d.bits == 0u) get_u32(lay, "bits", d.bits);
    if (d.bytes == 0u) get_u32(lay, "bytes", d.bytes);
    if (d.is_hfa == TriBool::UNSET) d.is_hfa = get_tribool(lay, "hfa");
    if (d.is_hva == TriBool::UNSET) d.is_hva = get_tribool(lay, "hva");
    const int32_t mem_arr = obj_get(lay, "members");
    if (mem_arr >= 0) parse_members_array(mem_arr, d.members, d.member_count);
    const int32_t pad_arr = obj_get(lay, "padding");
    if (pad_arr >= 0 && workspace().nodes[pad_arr].kind == JsonNode::ARR) {
      const uint32_t pstart = workspace().padding_count;
      uint32_t pcount = 0u;
      for (int32_t c = workspace().nodes[pad_arr].first_child; c >= 0; c = workspace().nodes[c].next_sibling) {
        if (workspace().nodes[c].kind != JsonNode::OBJ || workspace().padding_count >= kMaxPaddings) {
          workspace().padding_count = pstart;
          d.members = nullptr;
          d.member_count = 0u;
          return d;
        }
        PaddingSpan& ps = workspace().paddings[workspace().padding_count++];
        mem_zero(&ps, sizeof(ps));
        if (!read_padding_span(c, ps)) {
          workspace().padding_count = pstart;
          d.members = nullptr;
          d.member_count = 0u;
          return d;
        }
        ++pcount;
      }
      d.padding = workspace().paddings + pstart;
      d.padding_count = pcount;
    }
  }
  return d;
}

// ============================================================================
// Freestanding JSON serializer
// ============================================================================

class JsonWriter {
 public:
  JsonWriter(char* buf, uint32_t cap) : buf_(buf), cap_(cap), pos_(0u), overflow_(false) {}

  bool ok() const { return !overflow_; }
  uint32_t size() const { return pos_; }

  void ch(char c) {
    if (pos_ < cap_) {
      buf_[pos_++] = c;
    } else {
      overflow_ = true;
    }
  }

  void raw(const char* s) {
    if (!s) return;
    for (size_t i = 0u; s[i] != '\0'; ++i) ch(s[i]);
  }

  void str(const char* s) {
    ch('"');
    if (s) {
      for (size_t i = 0u; s[i] != '\0'; ++i) {
        const char c = s[i];
        if (c == '"' || c == '\\') {
          ch('\\');
          ch(c);
        } else if (c == '\n') {
          raw("\\n");
        } else if (c == '\r') {
          raw("\\r");
        } else if (c == '\t') {
          raw("\\t");
        } else {
          ch(c);
        }
      }
    }
    ch('"');
  }

  void u32(uint32_t v) {
    if (v == 0u) {
      ch('0');
      return;
    }
    char tmp[16];
    uint32_t n = 0u;
    while (v > 0u) {
      tmp[n++] = static_cast<char>('0' + (v % 10u));
      v /= 10u;
    }
    while (n > 0u) ch(tmp[--n]);
  }

  void i32(int32_t v) {
    if (v < 0) {
      ch('-');
      u32(static_cast<uint32_t>(-static_cast<int64_t>(v)));
    } else {
      u32(static_cast<uint32_t>(v));
    }
  }

  void boolean(bool b) { raw(b ? "true" : "false"); }

  void reg_str(RegRef r) {
    ch('"');
    ch(r.bank == RegBank::FP ? 'v' : 'x');
    u32(r.index);
    ch('"');
  }

  void kv_str(const char* k, const char* v, bool& first) {
    if (!first) ch(',');
    first = false;
    str(k);
    ch(':');
    str(v);
  }

  void kv_u32(const char* k, uint32_t v, bool& first) {
    if (!first) ch(',');
    first = false;
    str(k);
    ch(':');
    u32(v);
  }

  void kv_i32(const char* k, int32_t v, bool& first) {
    if (!first) ch(',');
    first = false;
    str(k);
    ch(':');
    i32(v);
  }

  void kv_bool(const char* k, bool v, bool& first) {
    if (!first) ch(',');
    first = false;
    str(k);
    ch(':');
    boolean(v);
  }

  void kv_null(const char* k, bool& first) {
    if (!first) ch(',');
    first = false;
    str(k);
    raw(":null");
  }

  void kv_key(const char* k, bool& first) {
    if (!first) ch(',');
    first = false;
    str(k);
    ch(':');
  }

 private:
  char* buf_;
  uint32_t cap_;
  uint32_t pos_;
  bool overflow_;
};

const char* extension_name(CallerExtension ext) {
  switch (ext) {
    case CallerExtension::SIGN_EXTEND_32: return "sign-extend-to-32";
    case CallerExtension::ZERO_EXTEND_32: return "zero-extend-to-32";
    default: return "";
  }
}

const char* swift_role_name(SwiftParamRole role) {
  switch (role) {
    case SwiftParamRole::SWIFT_SELF: return "swiftself";
    case SwiftParamRole::SWIFT_ERROR: return "swifterror";
    case SwiftParamRole::SWIFT_ASYNC: return "swiftasync";
    default: return "";
  }
}

void write_src(JsonWriter& w, const AbiRegSrc& s, Arm64AbiVariant variant) {
  w.ch('{');
  bool f = true;
  w.kv_str("t", "reg", f);
  w.kv_key("reg", f);
  w.reg_str(s.reg);
  w.kv_u32("bits", s.bits, f);
  if (s.possible) {
    w.kv_bool("possible", true, f);
    w.kv_bool("mustUse", false, f);
    w.kv_bool("exact", false, f);
    w.kv_str("certainty", "unknown", f);
    if (s.abi_class == AbiClass::VARIADIC_UNKNOWN_GP ||
        s.abi_class == AbiClass::VARIADIC_UNKNOWN_FP_VECTOR) {
      w.kv_str("purpose", "variadic-tail-candidate", f);
    }
    w.kv_str("abiClass", abi_class_name(s.abi_class), f);
  } else {
    if (variant == Arm64AbiVariant::AAPCS64) {
      if (s.abi_class == AbiClass::AGGREGATE_INDIRECT_COPY) {
        w.kv_str("purpose", "aggregate-indirect-copy", f);
      } else if (s.abi_class == AbiClass::WIDE_INTEGER) {
        w.kv_str("purpose", "wide-integral-piece", f);
      } else if (s.abi_class == AbiClass::AGGREGATE) {
        w.kv_str("purpose", "aggregate-piece", f);
      }
    }
    w.kv_bool("possible", false, f);
    w.kv_bool("mustUse", true, f);
  }
  if (s.swift_role != SwiftParamRole::NONE) {
    if (!s.possible) w.kv_str("abiClass", abi_class_name(s.abi_class), f);
    w.kv_str("swiftRole", swift_role_name(s.swift_role), f);
    if (s.implicit) w.kv_bool("implicit", true, f);
  }
  w.ch('}');
}

void write_arg(JsonWriter& w, const ClassifiedArg& a, Arm64AbiVariant variant) {
  w.ch('{');
  bool f = true;
  if (a.index < 0) {
    w.kv_null("index", f);
  } else {
    w.kv_i32("index", a.index, f);
  }
  w.kv_str("location", arg_location_name(a.location), f);

  if (a.swift_role != SwiftParamRole::NONE) {
    w.kv_str("swiftRole", swift_role_name(a.swift_role), f);
  }
  if (a.location == ArgLocation::UNKNOWN) {
    w.kv_str("abiClass", abi_class_name(a.abi_class), f);
    if (a.aggregate) w.kv_bool("aggregate", true, f);
    if (a.bits > 0u) w.kv_u32("bits", a.bits, f);
    w.kv_bool("partial", true, f);
    w.kv_bool("possible", true, f);
    w.kv_bool("mustUse", false, f);
    w.kv_bool("exact", false, f);
    w.kv_str("certainty", "unknown", f);
    w.kv_str("reason", a.reason ? a.reason : "", f);
    w.ch('}');
    return;
  }

  if (a.location == ArgLocation::UNSUPPORTED) {
    w.kv_str("abiClass", abi_class_name(a.abi_class), f);
    w.kv_bool("pointer", false, f);
    w.kv_bool("scalable", true, f);
    w.kv_str("evidence", "unsupported-aapcs64-sve", f);
    w.ch('}');
    return;
  }

  const bool is_reg = (a.location == ArgLocation::REGISTER || a.location == ArgLocation::REGISTERS);
  const bool is_fp_or_homog = (a.abi_class == AbiClass::FP || a.abi_class == AbiClass::VECTOR ||
                               a.abi_class == AbiClass::HFA || a.abi_class == AbiClass::HVA);
  if (is_reg) {
    const bool emit_regs =
        (a.location == ArgLocation::REGISTERS || a.reg_count > 1u) ||
        (variant == Arm64AbiVariant::AAPCS64 && is_fp_or_homog) ||
        (variant != Arm64AbiVariant::AAPCS64 && a.abi_class != AbiClass::AGGREGATE_INDIRECT_COPY);
    if (emit_regs && a.reg_count > 0u) {
      w.kv_key("regs", f);
      w.ch('[');
      for (uint8_t i = 0u; i < a.reg_count; ++i) {
        if (i > 0u) w.ch(',');
        w.reg_str(a.regs[i]);
      }
      w.ch(']');
    }
    if (a.reg_count > 0u) {
      w.kv_key("reg", f);
      w.reg_str(a.regs[0]);
    }
  } else if (a.location == ArgLocation::STACK) {
    w.kv_u32("offset", a.stack_offset, f);
    w.kv_u32("bytes", a.bytes, f);
    if (variant != Arm64AbiVariant::AAPCS64 && a.alignment_bytes > 0u && a.abi_class != AbiClass::AGGREGATE_INDIRECT_COPY) {
      w.kv_u32("alignmentBytes", a.alignment_bytes, f);
    }
  }

  if (a.aggregate && a.abi_class == AbiClass::AGGREGATE && variant == Arm64AbiVariant::AAPCS64) {
    // In AAPCS64 aggregate register/stack entries, JS puts aggregate:true before abiClass
    w.kv_bool("aggregate", true, f);
  }
  w.kv_str("abiClass", abi_class_name(a.abi_class), f);
  if (a.abi_class != AbiClass::VARIADIC_UNKNOWN_GP && a.abi_class != AbiClass::VARIADIC_UNKNOWN_FP_VECTOR &&
      a.abi_class != AbiClass::UNKNOWN_GP && a.abi_class != AbiClass::UNKNOWN_FP_VECTOR) {
    w.kv_bool("pointer", a.pointer, f);
  }
  w.kv_u32("bits", a.bits, f);

  const bool is_homog = (a.abi_class == AbiClass::HFA || a.abi_class == AbiClass::HVA);

  if (a.abi_class == AbiClass::AGGREGATE_INDIRECT_COPY) {
    w.kv_u32("bytes", a.bytes, f);
    w.kv_u32("pointeeBits", a.pointee_bits, f);
    w.kv_bool("aggregate", true, f);
    w.kv_bool("callerCopy", true, f);
    w.kv_bool("mayContainPointers", a.may_contain_pointers, f);
    if (variant == Arm64AbiVariant::AAPCS64 && a.location == ArgLocation::STACK) {
      w.kv_u32("alignment", 8u, f);
    }
  } else if (is_reg) {
    if (variant == Arm64AbiVariant::AAPCS64) {
      if (a.abi_class == AbiClass::WIDE_INTEGER ||
          (a.abi_class == AbiClass::AGGREGATE && a.location == ArgLocation::REGISTERS)) {
        w.kv_u32("alignment", a.alignment_bytes, f);
      }
      // ARM64-ABI-R1-001: float_bits with bits:16 has a GP register
      // width but no owner byte span. Only publish explicit scalar sizes
      // (arm64-abi-wasm-js-conformance.test.mjs, JS scalarLayout).
      const CallPrototype& proto = workspace().proto;
      const bool scalar = a.abi_class == AbiClass::INTEGER || a.abi_class == AbiClass::FP ||
                          a.abi_class == AbiClass::VECTOR;
      const bool explicit_bytes = a.index >= 0 && static_cast<uint32_t>(a.index) < proto.arg_count &&
                                  proto.args && proto.args[a.index].has_explicit_bytes;
      if ((!scalar || explicit_bytes) && a.bytes > 0u && a.abi_class != AbiClass::VARIADIC_UNKNOWN_GP &&
          a.abi_class != AbiClass::VARIADIC_UNKNOWN_FP_VECTOR) {
        w.kv_u32("bytes", a.bytes, f);
      }
      if (a.abi_class == AbiClass::AGGREGATE) {
        w.kv_bool("mayContainPointers", a.may_contain_pointers, f);
      }
    } else {
      if (a.bytes > 0u && (is_fp_or_homog || a.abi_class == AbiClass::AGGREGATE ||
                           a.abi_class == AbiClass::WIDE_INTEGER)) {
        w.kv_u32("bytes", a.bytes, f);
      }
      if (a.abi_class == AbiClass::AGGREGATE) {
        w.kv_bool("aggregate", true, f);
        w.kv_u32("alignmentBytes", a.alignment_bytes, f);
      }
    }
  } else if (a.location == ArgLocation::STACK) {
    if (variant == Arm64AbiVariant::AAPCS64) {
      if (!is_homog && a.alignment_bytes > 0u) {
        const uint32_t stk_al = a.alignment_bytes < 8u ? 8u : (a.alignment_bytes > 16u ? 16u : a.alignment_bytes);
        w.kv_u32("alignment", stk_al, f);
      }
      if (a.abi_class == AbiClass::AGGREGATE) {
        w.kv_bool("mayContainPointers", a.may_contain_pointers, f);
      }
    } else {
      if (a.abi_class == AbiClass::AGGREGATE) {
        w.kv_bool("aggregate", true, f);
      }
    }
  }

  if (is_homog) {
    w.kv_bool("aggregate", true, f);
    w.kv_u32("members", a.members, f);
    w.kv_u32("memberCount", a.members, f);
    w.kv_u32("elementBits", a.element_bits, f);
    w.kv_u32("elementBytes", a.element_bytes, f);
    if (a.location == ArgLocation::STACK) {
      w.kv_u32("stackElementBytes", a.stack_element_bytes, f);
      if (variant == Arm64AbiVariant::AAPCS64) {
        w.kv_u32("alignment", a.alignment_bytes, f);
      }
    }
    w.kv_bool("homogeneousLayoutProven", true, f);
  }

  if (a.piece_count > 0u) {
    w.kv_key("pieces", f);
    w.ch('[');
    for (uint8_t i = 0u; i < a.piece_count; ++i) {
      const AbiPiece& p = a.pieces[i];
      if (i > 0u) w.ch(',');
      w.ch('{');
      bool pf = true;
      w.kv_u32("pieceIndex", p.piece_index, pf);
      w.kv_u32("order", p.order, pf);
      if (p.is_stack) {
        w.kv_u32("stackOffset", p.stack_offset, pf);
        if (is_homog && p.stack_alignment > 0u && variant == Arm64AbiVariant::AAPCS64) {
          w.kv_u32("stackAlignment", p.stack_alignment, pf);
        }
      } else {
        w.kv_key("reg", pf);
        w.reg_str(p.reg);
      }
      w.kv_u32("bits", p.bits, pf);
      w.kv_u32("bytes", p.bytes, pf);
      w.kv_u32("byteOffset", p.byte_offset, pf);
      w.kv_str("abiClass", abi_class_name(p.abi_class), pf);
      w.ch('}');
    }
    w.ch(']');
  }

  w.kv_bool("possible", a.possible, f);
  w.kv_bool("mustUse", a.must_use, f);
  if (a.possible) {
    w.kv_bool("exact", false, f);
    w.kv_str("certainty", "unknown", f);
    if (a.abi_class == AbiClass::VARIADIC_UNKNOWN_GP) {
      w.kv_bool("mayContainPointers", true, f);
    }
  }
  if (a.caller_extended) {
    w.kv_bool("callerExtended", true, f);
    w.kv_str("extension", extension_name(a.extension), f);
  }
  if (a.variadic_anonymous) {
    w.kv_bool("variadicAnonymous", true, f);
  }
  if (a.compact_darwin_slot) {
    w.kv_bool("compactDarwinSlot", true, f);
  }
  w.ch('}');
}


void write_call_args_json(JsonWriter& w, const ClassifiedCallArgs& res, Arm64AbiVariant variant) {
  w.ch('{');
  bool f = true;

  w.kv_key("srcs", f);
  w.ch('[');
  for (uint32_t i = 0u; i < res.src_count; ++i) {
    if (i > 0u) w.ch(',');
    write_src(w, res.srcs[i], variant);
  }
  w.ch(']');

  w.kv_key("arguments", f);
  w.ch('[');
  for (uint32_t i = 0u; i < res.arg_count; ++i) {
    if (i > 0u) w.ch(',');
    write_arg(w, res.args[i], variant);
  }
  w.ch(']');

  w.kv_key("stackArguments", f);
  w.ch('[');
  for (uint32_t i = 0u; i < res.stack_arg_count; ++i) {
    if (i > 0u) w.ch(',');
    write_arg(w, res.args[res.stack_arg_indices[i]], variant);
  }
  w.ch(']');

  w.kv_bool("stackArgsUnknown", res.stack_args_unknown, f);
  w.kv_bool("stackArgsMayContainPointers", res.stack_args_may_contain_pointers, f);

  w.kv_key("possibleRegisterInputs", f);
  w.ch('[');
  bool first_pri = true;
  for (uint32_t i = 0u; i < res.src_count; ++i) {
    if (!res.srcs[i].possible) continue;
    if (variant != Arm64AbiVariant::AAPCS64 &&
        res.srcs[i].abi_class != AbiClass::UNKNOWN_GP &&
        res.srcs[i].abi_class != AbiClass::UNKNOWN_FP_VECTOR) {
      continue;
    }
    if (!first_pri) w.ch(',');
    first_pri = false;
    write_src(w, res.srcs[i], variant);
  }
  w.ch(']');

  if (variant != Arm64AbiVariant::AAPCS64) {
    if (res.has_variadic_tail) {
      w.kv_key("variadicTail", f);
      w.ch('{');
      bool vf = true;
      w.kv_str("location", "stack", vf);
      w.kv_bool("possible", true, vf);
      w.kv_bool("mustUse", false, vf);
      w.kv_bool("exact", false, vf);
      w.kv_str("certainty", "unknown", vf);
      w.kv_u32("slotAlignmentBytes", res.variadic_tail_slot_alignment > 0u ? res.variadic_tail_slot_alignment : 8u, vf);
      w.kv_bool("mayContainPointers", true, vf);
      w.kv_str("reason", "darwin-arm64-variadic-stage-c-stack-only", vf);
      w.ch('}');
    } else {
      w.kv_null("variadicTail", f);
    }
  }

  if (variant == Arm64AbiVariant::DARWIN_SWIFT_ARM64) {
    if (cstr_eq(res.evidence, "prototype-darwin-swift-arm64")) {
      w.kv_bool("swiftSelf", res.swift_self, f);
      w.kv_bool("swiftThrows", res.swift_throws, f);
      w.kv_bool("swiftAsync", res.swift_async, f);
    }
    const auto reg = [&](const char* key, bool present, uint8_t index) {
      if (present) {
        w.kv_key(key, f);
        w.reg_str(RegRef{RegBank::GP, index});
      } else w.kv_null(key, f);
    };
    reg("swiftSelfRegister", res.swift_self, 20);
    reg("swiftErrorRegister", res.swift_throws, 21);
    reg("swiftAsyncRegister", res.swift_async, 22);
  }
  w.kv_bool("partial", res.partial, f);
  w.kv_str("evidence", res.evidence ? res.evidence : "", f);

  if (variant == Arm64AbiVariant::AAPCS64) {
    w.kv_bool("unsupported", res.unsupported, f);
    w.kv_key("unsupportedArguments", f);
    w.ch('[');
    bool first_ua = true;
    for (uint32_t i = 0u; i < res.arg_count; ++i) {
      if (res.args[i].location != ArgLocation::UNKNOWN &&
          res.args[i].location != ArgLocation::UNSUPPORTED) {
        continue;
      }
      if (!first_ua) w.ch(',');
      first_ua = false;
      write_arg(w, res.args[i], variant);
    }
    w.ch(']');
  }

  w.ch('}');
}

void write_return_json(JsonWriter& w, const ClassifiedReturn& r) {
  if (r.is_void) {
    w.raw("null");
    return;
  }

  w.ch('{');
  bool f = true;
  // #10047: the native classifier records Swift's independent error result;
  // preserve it in every non-void supported return JSON shape.
  // Regression: arm64-abi-wasm-js-conformance.test.mjs.
  const auto finish = [&]() {
    if (r.swift_throws && !r.unsupported) {
      w.kv_bool("swiftThrows", true, f);
      w.kv_key("swiftErrorReg", f);
      w.reg_str(RegRef{RegBank::GP, r.swift_error_reg});
    }
    w.ch('}');
  };

  if (r.indirect) {
    w.kv_null("reg", f);
    w.kv_key("regs", f);
    w.raw("[]");
    w.kv_u32("bits", r.pointer_bits > 0u ? r.pointer_bits : 64u, f);
    w.kv_bool("aggregate", true, f);
    w.kv_bool("indirect", true, f);
    w.kv_str("resultLocation", "memory", f);
    w.kv_str("abiClass", "indirect-result", f);
    w.kv_u32("pointerBits", r.pointer_bits > 0u ? r.pointer_bits : 64u, f);
    w.kv_str("hiddenResultPointer", "x8", f);
    finish();
    return;
  }

  if (r.abi_class == AbiClass::DARWIN_LONG_DOUBLE_WIDTH_CONFLICT) {
    w.kv_null("reg", f);
    w.kv_key("regs", f);
    w.raw("[]");
    w.kv_u32("bits", r.bits, f);
    w.kv_null("bytes", f);
    w.kv_bool("partial", true, f);
    w.kv_bool("unsupported", true, f);
    w.kv_bool("possible", true, f);
    w.kv_bool("mustUse", false, f);
    w.kv_bool("exact", false, f);
    w.kv_str("certainty", "unknown", f);
    w.kv_str("reason", r.reason ? r.reason : "", f);
    finish();
    return;
  }

  if (r.partial && r.reg_count == 0u) {
    w.kv_null("reg", f);
    w.kv_key("regs", f);
    w.raw("[]");
    if (r.bits > 0u) w.kv_u32("bits", r.bits, f);
    else w.kv_null("bits", f);
    if (r.bytes > 0u) w.kv_u32("bytes", r.bytes, f);
    else if (r.abi_class == AbiClass::AGGREGATE_UNPROVEN) w.kv_null("bytes", f);
    if (r.aggregate) w.kv_bool("aggregate", true, f);
    w.kv_bool("partial", true, f);
    if (r.reason) w.kv_str("reason", r.reason, f);
    finish();
    return;
  }

  if (r.homogeneous_layout_proven) {
    w.kv_key("reg", f);
    w.reg_str(r.regs[0]);
    w.kv_key("regs", f);
    w.ch('[');
    for (uint8_t i = 0u; i < r.reg_count; ++i) {
      if (i > 0u) w.ch(',');
      w.reg_str(r.regs[i]);
    }
    w.ch(']');
    w.kv_key("pieces", f);
    w.ch('[');
    for (uint8_t i = 0u; i < r.piece_count; ++i) {
      if (i > 0u) w.ch(',');
      w.ch('{');
      bool pf = true;
      w.kv_u32("pieceIndex", r.pieces[i].piece_index, pf);
      w.kv_u32("order", r.pieces[i].order, pf);
      w.kv_key("reg", pf);
      w.reg_str(r.pieces[i].reg);
      w.kv_str("abiClass", abi_class_name(r.pieces[i].abi_class), pf);
      w.kv_u32("bits", r.pieces[i].bits, pf);
      w.kv_u32("bytes", r.pieces[i].bytes, pf);
      w.kv_u32("byteOffset", r.pieces[i].byte_offset, pf);
      w.ch('}');
    }
    w.ch(']');
    w.kv_u32("bits", r.bits, f);
    w.kv_u32("bytes", r.bytes, f);
    w.kv_bool("aggregate", true, f);
    w.kv_str("abiClass", abi_class_name(r.abi_class), f);
    w.kv_u32("members", r.members, f);
    w.kv_u32("elementBits", r.element_bits, f);
    w.kv_bool("homogeneousLayoutProven", true, f);
    finish();
    return;
  }

  if (r.reg_count > 1u || (r.aggregate && r.reg_count >= 1u)) {
    w.kv_key("reg", f);
    w.reg_str(r.regs[0]);
    w.kv_key("regs", f);
    w.ch('[');
    for (uint8_t i = 0u; i < r.reg_count; ++i) {
      if (i > 0u) w.ch(',');
      w.reg_str(r.regs[i]);
    }
    w.ch(']');
    w.kv_u32("bits", r.bits, f);
    w.kv_u32("bytes", r.bytes, f);
    w.kv_bool("aggregate", r.aggregate, f);
    if (r.reg_count > 1u) {
      w.kv_bool("wideInteger", r.wide_integer, f);
    } else if (r.abi_class == AbiClass::INTEGER_AGGREGATE) {
      w.kv_str("abiClass", "integer-aggregate", f);
    }
    if (r.piece_count > 0u) {
      w.kv_key("pieces", f);
      w.ch('[');
      for (uint8_t i = 0u; i < r.piece_count; ++i) {
        if (i > 0u) w.ch(',');
        w.ch('{');
        bool pf = true;
        w.kv_u32("pieceIndex", r.pieces[i].piece_index, pf);
        w.kv_u32("order", r.pieces[i].order, pf);
        w.kv_key("reg", pf);
        w.reg_str(r.pieces[i].reg);
        w.kv_str("abiClass", abi_class_name(r.pieces[i].abi_class), pf);
        w.kv_u32("bits", r.pieces[i].bits, pf);
        w.kv_u32("bytes", r.pieces[i].bytes, pf);
        w.kv_u32("byteOffset", r.pieces[i].byte_offset, pf);
        w.ch('}');
      }
      w.ch(']');
    }
    finish();
    return;
  }

  // Scalar return (x0 or v0)
  w.kv_key("reg", f);
  w.reg_str(r.regs[0]);
  w.kv_u32("bits", r.bits, f);
  finish();
}

// JSON already excludes JS accessors, providers and cyclic records. Match the
// strict Darwin return boundary's remaining metadata checks in registry.js,
// before layout inference; a malformed shape is not merely unproven layout.
bool present_metadata(int32_t node) {
  return node >= 0 && workspace().nodes[node].kind != JsonNode::NUL;
}

template <size_t N>
bool valid_metadata_kind(const auto& get, const char* const (&keys)[N], JsonNode::Kind kind) {
  for (const char* key : keys) {
    const int32_t node = get(key);
    if (!present_metadata(node)) continue;
    const JsonNode& value = workspace().nodes[node];
    // exact_int is limited to JS's safe integer range by JsonReader. Do not
    // apply the tighter uint32_t restriction used by physical layout parsing.
    if (value.kind != kind || (kind == JsonNode::NUM && !value.exact_int)) return false;
  }
  return true;
}

bool valid_return_metadata(int32_t record, int32_t defaults = -1, uint32_t depth = 0u) {
  if (depth > 32u || (present_metadata(record) && workspace().nodes[record].kind != JsonNode::OBJ) ||
      (present_metadata(defaults) && workspace().nodes[defaults].kind != JsonNode::OBJ)) return false;
  const auto get = [record, defaults](const char* key) {
    const int32_t primary = obj_get(record, key);
    return primary >= 0 ? primary : obj_get(defaults, key);
  };
  constexpr const char* kStrings[] = {
      "type", "name", "kind", "abiClass", "class", "callingConvention", "convention", "cc",
      "returnType", "resultType", "ret", "result", "returnClass", "resultClass", "swiftRole"};
  constexpr const char* kIntegers[] = {
      "bits", "sizeBits", "returnBits", "returnBytes", "elementBits", "memberBits", "alignmentBytes",
      "alignBytes", "alignment", "lmul", "LMUL", "tupleCount", "nf", "byteOffset", "offsetBytes",
      "offset", "bytes", "sizeBytes", "length", "count", "memberCount", "fixedParameterCount"};
  constexpr const char* kBooleans[] = {
      "pointer", "isPointer", "aggregate", "isAggregate", "vector", "isVector", "floating",
      "complexX87", "x87", "nonTrivialForCalls", "nonTrivial", "trivialForCalls", "pod", "hfa",
      "hva", "mask", "vectorMask", "fixedLengthVector", "signed", "returnsValue", "void",
      "indirectResult", "variadic", "varargs", "named", "unnamed", "mayContainPointers",
      "containsPointers", "returnTrivialForCalls", "returnNonTrivialForCalls", "swiftSelf",
      "swiftself", "swiftError", "swifterror", "swiftAsync", "swiftasync", "swiftThrows", "throws", "async"};
  if (!valid_metadata_kind(get, kStrings, JsonNode::STR) ||
      !valid_metadata_kind(get, kIntegers, JsonNode::NUM) ||
      !valid_metadata_kind(get, kBooleans, JsonNode::BOOL)) return false;

  constexpr const char* kStringArrays[] = {"eightbyteClasses", "abiClasses", "returnEightbyteClasses"};
  for (const char* key : kStringArrays) {
    const int32_t node = get(key);
    if (!present_metadata(node)) continue;
    if (workspace().nodes[node].kind != JsonNode::ARR) return false;
    for (int32_t i = workspace().nodes[node].first_child; i >= 0; i = workspace().nodes[i].next_sibling) {
      if (workspace().nodes[i].kind != JsonNode::STR) return false;
    }
  }
  constexpr const char* kRecordArrays[] = {"args", "parameters", "params", "arguments", "members", "elements", "fields"};
  for (const char* key : kRecordArrays) {
    const int32_t node = get(key);
    if (!present_metadata(node)) continue;
    const JsonNode& value = workspace().nodes[node];
    if ((cstr_eq(key, "members") || cstr_eq(key, "elements")) &&
        value.kind == JsonNode::NUM && value.exact_int) continue;
    if (value.kind != JsonNode::ARR) return false;
    for (int32_t i = value.first_child; i >= 0; i = workspace().nodes[i].next_sibling) {
      if (workspace().nodes[i].kind == JsonNode::STR) continue;
      if (workspace().nodes[i].kind != JsonNode::OBJ || !valid_return_metadata(i, -1, depth + 1u)) return false;
    }
  }
  constexpr const char* kRecords[] = {"layout", "returnAggregate", "functionPrototype", "prototype"};
  for (const char* key : kRecords) {
    const int32_t node = get(key);
    if (!present_metadata(node)) continue;
    if (cstr_eq(key, "returnAggregate") && workspace().nodes[node].kind == JsonNode::BOOL) continue;
    if (!valid_return_metadata(node, -1, depth + 1u)) return false;
  }
  return true;
}

bool valid_structured_return_kind(int32_t prototype) {
  const int32_t layout = obj_get(prototype, "returnAggregate");
  if (layout < 0 || workspace().nodes[layout].kind != JsonNode::OBJ) return true;
  // A non-boolean tag must not let a structured result claim either an
  // indirect register or a pointer via its name. Match the JS ABI boundary.
  constexpr const char* kFlags[] = {"aggregate", "isAggregate", "pointer", "isPointer"};
  const auto get = [prototype](const char* key) { return obj_get(prototype, key); };
  return valid_metadata_kind(get, kFlags, JsonNode::BOOL);
}

bool valid_call_return_metadata(int32_t inp, int32_t opts, int32_t prototype) {
  constexpr const char* kCallingConvention[] = {"callingConvention", "convention", "cc"};
  const auto get = [inp](const char* key) { return obj_get(inp, key); };
  // Array options have no named metadata after JS snapshots enumerable keys.
  const int32_t authority = opts >= 0 && workspace().nodes[opts].kind == JsonNode::ARR ? -1 : opts;
  return valid_metadata_kind(get, kCallingConvention, JsonNode::STR) &&
      valid_return_metadata(prototype) && valid_return_metadata(authority);
}

void write_invalid_return_metadata(JsonWriter& writer) {
  writer.raw(R"({"reg":null,"partial":true,"exact":false,"certainty":"unknown","reason":"abi-prototype-metadata-invalid"})");
}

}  // namespace

extern "C" {

HEX_WASM_EXPORT("hex_classify_arm64_abi_vector")
uint32_t hex_classify_arm64_abi_vector(
    const uint8_t* in_ptr,
    uint32_t in_len,
    uint8_t* out_ptr,
    uint32_t out_cap) {
  if (!in_ptr || in_len == 0u || !out_ptr || out_cap == 0u) return 0u;

  auto& ws = workspace();
  mem_zero(&ws, sizeof(ws));

  JsonReader reader(reinterpret_cast<const char*>(in_ptr), in_len);
  const int32_t root = reader.parse();
  if (root < 0 || ws.nodes[root].kind != JsonNode::OBJ) return 0u;

  const char* target_str = nullptr;
  const char* op_str = nullptr;
  if (!get_str(root, "target", target_str) || !get_str(root, "operation", op_str)) return 0u;

  Arm64AbiVariant variant = Arm64AbiVariant::AAPCS64;
  if (cstr_eq_ci(target_str, "arm64-darwin")) {
    variant = Arm64AbiVariant::DARWIN_ARM64;
  } else if (cstr_eq_ci(target_str, "arm64-darwin-swift")) {
    variant = Arm64AbiVariant::DARWIN_SWIFT_ARM64;
  } else if (!cstr_eq_ci(target_str, "arm64-aapcs64")) {
    // B10-004: x86_64 cannot use x0 (arm64-abi-wasm-js-conformance.test.mjs).
    return 0u;
  }

  const int32_t inp = obj_get(root, "input");
  const int32_t opts = obj_get(root, "opts");

  ws.proto.fixed_param_count = -1;
  JsonWriter writer(reinterpret_cast<char*>(out_ptr), out_cap);
  const bool strict_darwin = variant != Arm64AbiVariant::AAPCS64;

  if (cstr_eq(op_str, "classifyArguments")) {
    int32_t cp = (inp >= 0) ? obj_get(inp, "callPrototype") : -1;
    if (cp < 0 && inp >= 0) cp = obj_get(inp, "functionPrototype");
    if (cp >= 0 && ws.nodes[cp].kind == JsonNode::OBJ) {
      bool bval = false;
      if (get_bool(cp, "variadic", bval) || get_bool(cp, "varargs", bval)) {
        ws.proto.variadic = bval;
      }
      int32_t fpc = -1;
      if (get_i32(cp, "fixedParameterCount", fpc)) ws.proto.fixed_param_count = fpc;
      // B10-001: swiftThrows:false, throws:true still requires x21.
      // Match the JS Swift argument classifier and serialize its dedicated
      // registers below (arm64-abi-wasm-js-conformance.test.mjs).
      const auto enabled = [cp](const char* key) {
        return get_tribool(cp, key) == TriBool::TRUE_VAL;
      };
      ws.proto.swift_throws = enabled("swiftThrows") || enabled("throws") || enabled("swift_throws");
      ws.proto.swift_async = enabled("swiftAsync") || enabled("async") || enabled("swift_async");

      int32_t args_arr = obj_get(cp, "args");
      if (args_arr < 0) args_arr = obj_get(cp, "parameters");
      if (args_arr < 0) args_arr = obj_get(cp, "params");
      if (args_arr < 0) args_arr = obj_get(cp, "arguments");
      if (args_arr >= 0 && ws.nodes[args_arr].kind == JsonNode::ARR) {
        ws.proto.has_args = true;
        uint32_t count = 0u;
        for (int32_t c = ws.nodes[args_arr].first_child; c >= 0; c = ws.nodes[c].next_sibling) {
          if (count >= kMaxClassifierArgs) return 0u;
          ws.args[count++] = parse_type_desc(c, false);
        }
        ws.proto.args = ws.args;
        ws.proto.arg_count = count;
      }
    }
    classify_arguments(variant, ws.proto, ws.call_args);
    write_call_args_json(writer, ws.call_args, variant);
  } else if (cstr_eq(op_str, "classifyCallReturn")) {
    const int32_t cp = (inp >= 0) ? obj_get(inp, "callPrototype") : -1;
    if (!valid_structured_return_kind(cp) ||
        (strict_darwin && !valid_call_return_metadata(inp, opts, cp))) {
      write_invalid_return_metadata(writer);
      return writer.ok() ? writer.size() : 0u;
    }
    if (cp >= 0) {
      ws.proto.has_return = true;
      ws.proto.ret = parse_type_desc(cp, true);
      bool bval = false;
      if (get_bool(cp, "swiftThrows", bval) || get_bool(cp, "throws", bval) ||
          get_bool(cp, "swift_throws", bval)) ws.proto.swift_throws = bval;
      if (get_bool(cp, "swiftAsync", bval) || get_bool(cp, "async", bval) ||
          get_bool(cp, "swift_async", bval)) ws.proto.swift_async = bval;
    }
    if (has_nontrivial_return_hint(opts) || has_nontrivial_return_hint(obj_get(opts, "returnAggregate"))) ws.proto.ret.non_trivial_for_calls = true;
    bool flag = false;
    if (variant == Arm64AbiVariant::DARWIN_SWIFT_ARM64) {
      const auto true_at = [&](int32_t obj, const char* key) {
        return get_bool(obj, key, flag) && flag;
      };
      ws.proto.swift_throws = true_at(cp, "swiftThrows") || true_at(cp, "throws") ||
                               true_at(opts, "swiftThrows") || true_at(opts, "throws");
    }
    const bool suppress_swift =
        (get_bool(cp,"returnsValue",flag) && !flag) ||
        (get_bool(opts,"returnsValue",flag) && !flag) ||
        (get_bool(cp,"void",flag) && flag) ||
        (get_bool(opts,"void",flag) && flag);
    if (variant == Arm64AbiVariant::DARWIN_SWIFT_ARM64 && suppress_swift) {
      classify_call_return(Arm64AbiVariant::DARWIN_ARM64, ws.proto, ws.call_ret);
      if (ws.proto.swift_throws || (get_bool(opts,"swiftThrows",flag) && flag) ||
          (get_bool(opts,"throws",flag) && flag)) {
        ws.call_ret.swift_throws = true;
        ws.call_ret.swift_error_reg = 21u;
      }
    } else {
      classify_call_return(variant, ws.proto, ws.call_ret);
    }
    write_return_json(writer, ws.call_ret);
  } else if (cstr_eq(op_str, "classifyFunctionReturn")) {
    // JS spreads these objects before guarding. Input keys, including null,
    // override default keys, and non-record inputs have no named metadata.
    const int32_t metadata_input = inp >= 0 && ws.nodes[inp].kind == JsonNode::OBJ ? inp : -1;
    const int32_t metadata_defaults = opts >= 0 && ws.nodes[opts].kind == JsonNode::OBJ ? opts : -1;
    if (strict_darwin && !valid_return_metadata(metadata_input, metadata_defaults)) {
      write_invalid_return_metadata(writer);
      return writer.ok() ? writer.size() : 0u;
    }
    // Spread defaults and input by key before choosing the preferred alias.
    const auto merged_obj = [&](const char* key) {
      const int32_t v = obj_get(inp,key);
      return v >= 0 ? v : obj_get(opts,key);
    };
    int32_t fp = merged_obj("functionPrototype");
    if (fp < 0 || ws.nodes[fp].kind == JsonNode::NUL ||
        (ws.nodes[fp].kind == JsonNode::BOOL && !ws.nodes[fp].bool_val)) fp = merged_obj("prototype");
    if (fp >= 0 && ws.nodes[fp].kind != JsonNode::OBJ) fp = -1;
    if (!valid_structured_return_kind(fp)) {
      write_invalid_return_metadata(writer);
      return writer.ok() ? writer.size() : 0u;
    }
    ws.proto.has_return = true;
    if (fp >= 0) {
      ws.proto.ret = parse_type_desc(fp, true);
      bool bval = false;
      if (get_bool(fp, "swiftThrows", bval) || get_bool(fp, "throws", bval) || get_bool(fp, "swift_throws", bval)) {
        ws.proto.swift_throws = bval;
      }
      if (get_bool(fp, "swiftAsync", bval) || get_bool(fp, "async", bval) || get_bool(fp, "swift_async", bval)) {
        ws.proto.swift_async = bval;
      }
    }
    // Merge top-level opts as defaults, then apply input overrides ({...opts, ...input}).
    auto apply_top_ret = [&](int32_t obj, bool overwrite) {
      if (obj < 0 || ws.nodes[obj].kind != JsonNode::OBJ) return;
      const char* s = nullptr;
      // With a selected prototype, scalar return hints are applied once
      // below, from the merged top-level keys rather than per-object defaults.
      if (fp < 0) {
        if (get_str(obj, "returnType", s) && (overwrite || !ws.proto.ret.type_name)) ws.proto.ret.type_name = s;
        if (get_str(obj, "returnClass", s) && (overwrite || !ws.proto.ret.abi_class_hint)) ws.proto.ret.abi_class_hint = s;
        uint32_t u = 0u;
        if (get_u32(obj, "returnBits", u) && (overwrite || ws.proto.ret.bits == 0u)) ws.proto.ret.bits = u;
      }
      bool rv = false;
      if (get_bool(obj, "returnsValue", rv) && (overwrite || !ws.proto.ret.returns_value)) ws.proto.ret.returns_value = rv;
      if (get_bool(obj, "void", rv) && (overwrite || !ws.proto.ret.is_void)) ws.proto.ret.is_void = rv;
      if (get_bool(obj, "swiftThrows", rv) || get_bool(obj, "throws", rv)) {
        if (overwrite || !ws.proto.swift_throws) ws.proto.swift_throws = rv;
      }
      if (get_bool(obj, "swiftAsync", rv) || get_bool(obj, "async", rv)) {
        if (overwrite || !ws.proto.swift_async) ws.proto.swift_async = rv;
      }
    };
    // #10047: for ordinary AAPCS64/Darwin function returns, only an
    // actual selected prototype supplies layout/member evidence. Top-level
    // scalar options are NOT a synthetic prototype. In particular, parsing
    // them as a TypeDesc leaked member counts, widths, layout and padding
    // into the complex-return path. Swift has a distinct top-level
    // aggregate-return extension, so retain its existing parsing path.
    const bool swift_top_aggregate =
        fp < 0 && variant == Arm64AbiVariant::DARWIN_SWIFT_ARM64;
    if (swift_top_aggregate) {
      const int32_t merged = merge_return_records(metadata_input, metadata_defaults);
      if (merged < 0 && (metadata_input >= 0 || metadata_defaults >= 0)) {
        write_invalid_return_metadata(writer);
        return writer.ok() ? writer.size() : 0u;
      }
      ws.proto.ret = parse_type_desc(merged, true);
      apply_top_ret(merged, true);

    } else {
      if (opts >= 0) apply_top_ret(opts, false);
      if (inp >= 0) apply_top_ret(inp, true);
    }
    if (variant == Arm64AbiVariant::DARWIN_SWIFT_ARM64) {
      // #10047: each alias is an independent boolean witness; the selected
      // prototype is independent of top-level input-over-defaults keys.
      // Regression: arm64-abi-wasm-js-conformance.test.mjs.
      bool value = false;
      const auto true_at = [&](int32_t obj, const char* key) {
        return get_bool(obj, key, value) && value;
      };
      const auto top_true = [&](const char* key) {
        return true_at(obj_get(inp, key) >= 0 ? inp : opts, key);
      };
      ws.proto.swift_throws = true_at(fp, "swiftThrows") || true_at(fp, "throws") ||
                               top_true("swiftThrows") || top_true("throws");
    }
    if (fp < 0) {
      ws.proto.ret.complex_return_member_metadata_present = false;
      if (!swift_top_aggregate) {
        bool flag = false;
        const int32_t ptr_owner = obj_get(inp, "pointer") >= 0 ? inp : opts;
        const int32_t is_ptr_owner = obj_get(inp, "isPointer") >= 0 ? inp : opts;
        if ((get_bool(ptr_owner, "pointer", flag) && flag) ||
            (get_bool(is_ptr_owner, "isPointer", flag) && flag)) {
          ws.proto.ret.is_pointer = TriBool::TRUE_VAL;
        }
      }
    }
    // #10047: top-level double/64 in opts must outrank a selected
    // prototype returning int64_t, even when input masks functionPrototype
    // with null. Input keys mask opts before the prototype fallback, just
    // as classifyAAPCS64FunctionReturn sees {...opts, ...input}.
    // Regression: arm64-abi-wasm-js-conformance.test.mjs.
    {
      const auto owner = [&](const char* key) {
        return obj_get(inp, key) >= 0 ? inp : opts;
      };
      const char* hint = nullptr;
      // #10047: null input masks a default even without a prototype
      // (opts float/32, input returnType:null => no register).
      // With a prototype, a null/empty scalar hint falls back to it.
      if (get_str(owner("returnType"), "returnType", hint) && hint[0] != '\0')
        ws.proto.ret.type_name = hint;
      else if (fp < 0 && merged_obj("returnType") >= 0)
        ws.proto.ret.type_name = nullptr;
      if (get_str(owner("returnClass"), "returnClass", hint) && hint[0] != '\0')
        ws.proto.ret.abi_class_hint = hint;
      else if (fp < 0 && merged_obj("returnClass") >= 0)
        ws.proto.ret.abi_class_hint = nullptr;
      uint32_t bits = 0u;
      if (get_u32(owner("returnBits"), "returnBits", bits))
        ws.proto.ret.bits = bits;
      else if (fp < 0 && merged_obj("returnBits") >= 0)
        ws.proto.ret.bits = 0u;
      if (fp < 0 && merged_obj("returnsValue") >= 0) {
        bool value = false;
        ws.proto.ret.returns_value = get_bool(owner("returnsValue"), "returnsValue", value) && value;
      }
      // #10047: double _Complex/64 plus an explicit 128-bit option must
      // not erase the contradictory prototype width. Keep every non-null
      // width witness independent of the scalar override. The native
      // classifier checks these only for the layout-free complex path.
      // Regression: arm64-abi-wasm-js-conformance.test.mjs.
      const auto record_width = [&](int32_t obj, const char* key) {
        const int32_t node = obj_get(obj, key);
        if (!present_metadata(node)) return;
        uint32_t width = 0u;
        if (!get_u32(obj, key, width) || width == 0u ||
            (ws.proto.ret.complex_return_width_evidence != 0u &&
             ws.proto.ret.complex_return_width_evidence != width)) {
          ws.proto.ret.complex_return_width_conflict = true;
          return;
        }
        ws.proto.ret.complex_return_width_evidence = width;
      };
      record_width(owner("returnBits"), "returnBits");
      record_width(fp, "returnBits");
      record_width(fp, "bits");
      record_width(fp, "sizeBits");
    }
    // The classifier's bool cannot distinguish an omitted hint from an
    // explicit false. Preserve that distinction at the JSON boundary, using
    // the same input-over-opts precedence as the JS function-return entry.
    const int32_t return_hint = obj_get(inp, "returnsValue") >= 0 ? inp : opts;
    bool returns = true;
    const bool explicit_no_return =
        (get_bool(return_hint, "returnsValue", returns) && !returns) ||
        (get_bool(fp, "returnsValue", returns) && !returns);
    if (explicit_no_return) ws.proto.ret.is_void = true;
    const auto merged_nontrivial = [&](const char* key, bool wanted) {
      const int32_t owner = obj_get(inp,key) >= 0 ? inp : opts;
      bool value = false;
      return get_bool(owner,key,value) && value == wanted;
    };
    const int32_t merged_aggregate = obj_get(inp,"returnAggregate") >= 0 ? obj_get(inp,"returnAggregate") : obj_get(opts,"returnAggregate");
    ws.proto.ret.non_trivial_for_calls = has_nontrivial_return_hint(fp) || has_nontrivial_return_hint(obj_get(fp,"returnAggregate")) ||
        merged_nontrivial("returnNonTrivialForCalls",true) || merged_nontrivial("nonTrivialForCalls",true) || merged_nontrivial("nonTrivial",true) ||
        merged_nontrivial("returnTrivialForCalls",false) || merged_nontrivial("trivialForCalls",false) || has_nontrivial_return_hint(merged_aggregate);
    classify_function_return(variant, ws.proto, ws.call_ret, fp >= 0);
    write_return_json(writer, ws.call_ret);
  } else {
    return 0u;
  }

  return writer.ok() ? writer.size() : 0u;
}

}  // extern "C"
