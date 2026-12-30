#include "hex_abi.hpp"
#include "member_edges.hpp"

#include <stddef.h>
#include <stdint.h>

// Policy for the evidence recorded by member_scan.cpp: which texts are a label
// for a quantity, and how strongly a function that changes the field next to
// such a label answers the question. The manual and automatic rankings share
// it. Quantity words arrive from the host (js/analysis/quantity-words.js).
namespace {
using namespace hex::member;
using U = uint32_t;
using V = uint64_t;
using I = int64_t;

inline bool lower(uint8_t c) { return c >= 'a' && c <= 'z'; }
inline bool upper(uint8_t c) { return c >= 'A' && c <= 'Z'; }
inline bool digit(uint8_t c) { return c >= '0' && c <= '9'; }
inline uint8_t fold(uint8_t c) { return upper(c) ? uint8_t(c | 32) : c; }

// ---- op 0: texts to labels ----
constexpr U kMaxText = 400;
constexpr U kMaxTokens = 48;
constexpr U kMaxFormats = 12;

struct Term { const uint8_t* text; U length, quantity; };
constexpr U kUnrelated = 0xffffffffu;    // quantity of a word that only contains a label word
struct Hit { U text, quantity; float weight; int8_t item, integer, real; uint8_t key; };
static_assert(sizeof(Hit) == 16);
struct Token { U at, length; bool ascii; };
struct Format { U at; char type; };

// Words that turn a quantity into its limit, price or tuning value.
constexpr const char* kRoles[] = {"max", "maximum", "min", "minimum", "total", "cap", "limit", "default", "initial",
  "base", "bonus", "per", "require", "required", "requires", "percent", "percentage", "scale", "scaling",
  "multiplier", "cost", "price", "rate"};
constexpr const char* kRolesWide[] = {"最大", "最小", "上限", "下限", "初期"};

U length_of(const char* s) { U n = 0; while (s[n]) ++n; return n; }
bool equal_fold(const uint8_t* a, const uint8_t* b, U n) {
  for (U i = 0; i < n; ++i) if (fold(a[i]) != b[i]) return false;
  return true;
}
// First occurrence of raw bytes, or n.
U find_bytes(const uint8_t* text, U n, const uint8_t* word, U length) {
  for (U i = 0; length && i + length <= n; ++i) {
    U k = 0;
    while (k < length && text[i + k] == word[k]) ++k;
    if (k == length) return i;
  }
  return n;
}

struct Label {
  uint8_t text[kMaxText];                // formats blanked out
  U length = 0;
  Token tokens[kMaxTokens]; U token_count = 0;
  Format formats[kMaxFormats]; U format_count = 0;
  float clarity = 0;
  uint8_t key = 0;

  static bool letter(uint8_t c) { return lower(fold(c)); }
  bool load(const uint8_t* s, U n) {
    if (n < 2 || n > kMaxText) return false;
    length = n;
    bool key_text = n <= 48;
    U letters = 0;
    for (U i = 0; i < n; ++i) {
      text[i] = s[i];
      const uint8_t c = s[i];
      key_text &= letter(c) || digit(c) || c == '_' || c == '.' || c == '-' || c == '/' || c == ':';
      letters += letter(c) || c >= 0x80;
    }
    key = key_text;
    if (letters < 2) return false;
    for (U i = 0; i < n; ++i) if (s[i] == '%') {
      U j = i + 1;
      if (j < n && s[j] == '%') { text[i] = text[j] = ' '; i = j; continue; }
      while (j < n && (s[j] == '-' || s[j] == '+' || s[j] == ' ' || s[j] == '#' || s[j] == '*' || s[j] == '.' || digit(s[j]))) ++j;
      while (j < n && (s[j] == 'h' || s[j] == 'l' || s[j] == 'L' || s[j] == 'q' || s[j] == 'z' || s[j] == 'j' || s[j] == 't')) ++j;
      if (j >= n || !(letter(s[j]) || s[j] == '@')) continue;
      if (format_count < kMaxFormats) formats[format_count++] = {i, char(s[j])};
      for (U k = i; k <= j; ++k) text[k] = ' ';
      i = j;
    }
    split();
    // Prose mentions a quantity in passing; a caption or key names it.
    // REG-MEMBER-CAMEL (tests/member-label-rank.test.mjs): "btnClearUpperLevel"
    // counted as one word and was as clear a label as "Level", although
    // "btn_clear_upper_level" was not. Count the words that split() found.
    U words = 0, wide = 0;
    for (U i = 0; i < n; ++i) wide += text[i] >= 0x80;
    for (U i = 0; i < token_count; ++i) words += tokens[i].ascii && tokens[i].length >= 2 && letter(text[tokens[i].at]);
    words += wide / 12;
    clarity = words <= 2 ? 1.f : words <= 3 ? .8f : words <= 6 ? .45f : .25f;
    return true;
  }
  void add(U at, U n, bool ascii) { if (token_count < kMaxTokens) tokens[token_count++] = {at, n, ascii}; }
  // "HPBar", "maxHp" and "hero_hp2" hold the word "hp"; "ship" does not.
  void split() {
    for (U i = 0; i < length;) {
      const uint8_t c = text[i];
      U j = i;
      if (c >= 0x80) { while (j < length && text[j] >= 0x80) ++j; add(i, j - i, false); }
      else if (upper(c)) {
        while (j < length && upper(text[j])) ++j;
        if (j < length && lower(text[j])) {
          if (j - i > 1) --j;                                         // HP|Bar
          else while (j < length && lower(text[j])) ++j;
        }
        add(i, j - i, true);
      } else if (lower(c)) { while (j < length && lower(text[j])) ++j; add(i, j - i, true); }
      else if (digit(c)) { while (j < length && digit(text[j])) ++j; add(i, j - i, true); }
      else ++j;
      i = j;
    }
  }
  // REG-MEMBER-COMPOUND (tests/member-label-rank.test.mjs): Japanese is written
  // without spaces, so the bytes of "life" also occur in "rifle" and those of
  // "mana" in "manners". Blank such words before looking for a quantity.
  // REG-MEMBER-TECH-LEVEL (same file): two ASCII words such as "low level" are
  // matched as tokens, and only they stop counting. "low_level_alloc.cc" and
  // "prev->levels" are not the level of anything in a game.
  void hide(const Term& t) {
    if (t.text[0] < 0x80) {
      U space = 0, kept = 0;
      while (space < t.length && t.text[space] != ' ') ++space;
      if (space == t.length) return;
      for (U i = 0; i < token_count; ++i) {
        if (i + 1 < token_count && token_is(i, t.text, space) && token_is(i + 1, t.text + space + 1, t.length - space - 1)) { ++i; continue; }
        tokens[kept++] = tokens[i];
      }
      token_count = kept;
      return;
    }
    for (U at; (at = find_bytes(text, length, t.text, t.length)) < length;) for (U k = 0; k < t.length; ++k) text[at + k] = ' ';
  }
  bool token_is(U i, const uint8_t* word, U n) const {
    return tokens[i].ascii && tokens[i].length == n && equal_fold(text + tokens[i].at, word, n);
  }
  // Byte position of the term, or length.
  U find(const Term& t) const {
    if (t.text[0] >= 0x80) return find_bytes(text, length, t.text, t.length);
    U space = 0;
    while (space < t.length && t.text[space] != ' ') ++space;
    for (U i = 0; i < token_count; ++i) {
      if (!token_is(i, t.text, space)) continue;
      if (space == t.length || (i + 1 < token_count && token_is(i + 1, t.text + space + 1, t.length - space - 1))) return tokens[i].at;
    }
    return length;
  }
  bool other_role() const {
    for (const char* role : kRoles) for (U i = 0; i < token_count; ++i)
      if (token_is(i, reinterpret_cast<const uint8_t*>(role), length_of(role))) return true;
    for (const char* role : kRolesWide)
      if (find_bytes(text, length, reinterpret_cast<const uint8_t*>(role), length_of(role)) < length) return true;
    return false;
  }
  // REG-MEMBER-ASSET (tests/member-label-rank.test.mjs): "medal_get000.mamodel" is
  // a picture and "all_num_lv01_0_3_1" one of a numbered series of them. Beside a call
  // they were as clear as "Medals", and named two unrelated functions of 2 games
  // the medals and the level. The one that adds a coin also plays "coin.wav", so halve.
  // "player.score" ends in the quantity itself and is a name, not a file.
  bool asset(U at) const {
    if (!key) return false;
    U dot = length, numbers = 0;
    for (U i = 0; i < length; ++i) if (text[i] == '.') dot = i;
    for (U i = 0; i < token_count; ++i) numbers += digit(text[tokens[i].at]);
    if (dot < length && dot > at && length - dot >= 3 && length - dot <= 9 && letter(text[dot + 1])) {
      U i = dot + 1;
      while (i < length && (letter(text[i]) || digit(text[i]))) ++i;
      if (i == length) return true;
    }
    return numbers >= 2;
  }
  void slot(U at, Hit& hit) const {
    hit.item = hit.integer = hit.real = -1;
    if (!format_count) return;
    U item = 0;
    while (item + 1 < format_count && formats[item].at < at) ++item;
    if (formats[item].at < at) item = format_count - 1;
    U integers = 0, reals = 0;
    bool real = false;
    for (U i = 0; i <= item; ++i) {
      const char c = fold(uint8_t(formats[i].type));
      real = c == 'f' || c == 'g' || c == 'e' || c == 'a';
      if (i < item) { if (real) ++reals; else ++integers; }
    }
    hit.item = int8_t(item);
    (real ? hit.real : hit.integer) = int8_t(real ? reals : integers);
  }
};

int32_t match(U* data, U size) {
  const U texts = data[0], terms = data[1], bytes = data[2], capacity = data[3];
  const V want = 32 + V(terms) * 12 + V(texts) * 8 + ((V(bytes) + 7) & ~V(7)) + V(capacity) * sizeof(Hit);
  if (want != size) return -1;
  const U* term_rows = data + 8;                   // offset, length, quantity
  const U* text_rows = term_rows + 3 * terms;      // offset, length
  const auto* blob = reinterpret_cast<const uint8_t*>(text_rows + 2 * texts);
  auto* out = reinterpret_cast<Hit*>(const_cast<uint8_t*>(blob) + ((bytes + 7u) & ~7u));
  for (U i = 0; i < terms; ++i) if (!term_rows[3*i+1] || V(term_rows[3*i]) + term_rows[3*i+1] > bytes) return -1;
  U count = 0;
  for (U i = 0; i < texts; ++i) {
    if (V(text_rows[2*i]) + text_rows[2*i+1] > bytes) return -1;
    Label label;
    if (!label.load(blob + text_rows[2*i], text_rows[2*i+1])) continue;
    const U first = count;
    for (U t = 0; t < terms; ++t) if (term_rows[3*t+2] == kUnrelated) label.hide({blob + term_rows[3*t], term_rows[3*t+1], kUnrelated});
    for (U t = 0; t < terms; ++t) {
      if (term_rows[3*t+2] == kUnrelated) continue;
      const Term term{blob + term_rows[3*t], term_rows[3*t+1], term_rows[3*t+2]};
      const U at = label.find(term);
      if (at == label.length) continue;
      bool known = false;
      for (U j = first; j < count; ++j) known |= out[j].quantity == term.quantity;
      if (known) continue;
      if (count == capacity) return -2;
      Hit& hit = out[count++];
      // REG-MEMBER-ROLE (tests/member-label-rank.test.mjs): "max_gold" is
      // about the limit. It may stand beside the value, so halve, not drop.
      const float role = label.other_role() ? .5f : 1.f;
      hit = {i, term.quantity, label.clarity * role * (label.asset(at) ? .5f : 1.f), -1, -1, -1, label.key};
      label.slot(at, hit);
    }
  }
  data[4] = count;
  return int32_t(count);
}

// ---- op 1: labels to functions ----
struct Write { V place, root; U function, site, breadth; uint8_t width, mod, flags, parameter; };
struct Bind { U function, label; float weight; int8_t width; uint8_t flags, kind, computed; V place, link; };   // link: root, or callee
struct Result { double points; U function, site, bind, kind; };
static_assert(sizeof(Write) == 32 && sizeof(Bind) == 32 && sizeof(Result) == 24);
enum RowFlag : uint8_t { Vector = 1, Global = 2, Indexed = 4 };
constexpr U kOffsets = 16384;
constexpr U kLabels = 64;
constexpr double kPoints = 55, kClear = .2;
constexpr U kOther = 0xffffffffu;                       // no row; Mention.text: names another quantity
constexpr double kLead = 50, kLeadHalf = 15;            // best form without a label, places until half

template <class Less> void sort_rows(U* order, U n, Less less) {
  // Heap sort: no scratch, no recursion, order fixed by the comparison.
  const auto sift = [&](U root, U end) {
    for (U child; (child = 2 * root + 1) < end; root = child) {
      if (child + 1 < end && less(order[child], order[child + 1])) ++child;
      if (!less(order[root], order[child])) return;
      const U t = order[root]; order[root] = order[child]; order[child] = t;
    }
  };
  for (U i = n / 2; i--;) sift(i, n);
  for (U end = n; end > 1;) {
    const U t = order[0]; order[0] = order[--end]; order[end] = t;
    sift(0, end);
  }
}

double power(double x, U n) { double y = 1; for (; n; n >>= 1, x *= x) if (n & 1) y *= x; return y; }
double log2_of(U n) {                    // linear between powers of two
  const U e = 31 - U(__builtin_clz(n | 1));
  return e + (double(n) / double(V(1) << e) - 1);
}

// Is the writer's object the one that stood next to the label?
double affinity(const Bind& b, const Write& w, const U* counts) {
  if ((b.flags ^ w.flags) & Global) return 0;
  // REG-MEMBER-INDEXED (tests/pinpoint-3d-generic.test.mjs): [a,i]
  // and [b,j] both have displacement zero. Offset rarity cannot link them.
  if ((b.flags | w.flags) & Indexed) {
    if (b.link && w.root && b.link != w.root) return 0;
    if (!w.place && !(b.link && b.link == w.root)) return 0;
  }
  if ((b.flags & Global) || b.function == w.function || (b.link && b.link == w.root)) return 1;
  // REG-MEMBER-RARE (tests/member-label-rank.test.mjs): offset 8 exists in
  // every class, 0x30c in a few. Without a type, rarity and nearby code
  // (one source file) are what links two functions to the same class.
  const U users = w.place < kOffsets ? counts[w.place] : 1;
  const double rare = .9 / (1 + users / 25.);
  const U distance = b.function > w.function ? b.function - w.function : w.function - b.function;
  const double near = distance > 64 ? 0 : .6 * power(.960789439152, distance);
  return rare > near ? rare : near;
}
double change(const Write& w) {
  double g = w.mod & 3 ? 1 : w.mod & 4 ? .6 : w.mod & 24 ? .4 : .25;
  if (w.width == 8 && !(w.flags & Vector) && (w.mod & 7) == 4) g *= .3;     // pointer++
  // REG-MEMBER-FOCUS (tests/member-label-rank.test.mjs): one function
  // changes one counter, another resets thirty fields. Both write the field; the first is it.
  return g * (.3 + .7 / (1 + log2_of(w.breadth ? w.breadth : 1)));
}
bool same_field(const Bind& b, const Write& w) {
  if (b.width < 0) return true;
  return U(b.width) == w.width && !((b.flags ^ w.flags) & Vector);
}

struct Best {
  struct Entry { double value; U label, bind, site, kind; } rows[kLabels];
  U count = 0;
  void add(double value, U label, U bind, U site, U kind) {
    for (U i = 0; i < count; ++i) if (rows[i].label == label) {
      if (value > rows[i].value) rows[i] = {value, label, bind, site, kind};
      return;
    }
    if (count < kLabels) { rows[count++] = {value, label, bind, site, kind}; return; }
    U low = 0;
    for (U i = 1; i < count; ++i) if (rows[i].value < rows[low].value) low = i;
    if (value > rows[low].value) rows[low] = {value, label, bind, site, kind};
  }
  // Four labels at most: a debug screen repeats every word.
  bool result(U function, Result& out) {
    if (!count) return false;
    double rest = 1;
    for (U round = 0; round < 4 && round < count; ++round) {
      U top = round;
      for (U i = round + 1; i < count; ++i)
        if (rows[i].value > rows[top].value || (rows[i].value == rows[top].value && rows[i].label < rows[top].label)) top = i;
      const Entry e = rows[top]; rows[top] = rows[round]; rows[round] = e;
      const double v = e.value < .95 ? e.value : .95;
      rest *= 1 - (round ? .5 : 1) * v;
    }
    out = {1 - rest, function, rows[0].site, rows[0].bind, rows[0].kind};
    return true;
  }
};

// ---- op 2: which global object an argument holds ----
constexpr U kParameters = 4;
struct Pass { U caller, callee, root; uint8_t to, own; uint16_t pad; };
static_assert(sizeof(Pass) == 16);

// REG-MEMBER-PASSED (tests/member-label-rank.test.mjs): the status line reads
// player->gold through a global pointer, earn(p, n) through x0. All
// callers pass the same pointer, so both are one object. An argument that
// receives two different objects stays unknown.
// header: [0] edges, [1] functions. Then edges and one cell per argument, kept
// by the host between batches: 0 unset, 1 several objects, else a root number.
// Returns how many cells changed.
int32_t resolve(U* data, U size) {
  const U edges = data[0], functions = data[1];
  const V cells = V(functions) * kParameters;
  if (32 + V(edges) * sizeof(Pass) + cells * 4 != size) return -1;
  const auto* e = reinterpret_cast<const Pass*>(data + 8);
  auto* roots = const_cast<U*>(reinterpret_cast<const U*>(e + edges));
  constexpr U kSeveral = 1;
  U changed = 0;
  for (U i = 0; i < edges; ++i) {
    if (e[i].caller >= functions || e[i].callee >= functions || e[i].to >= kParameters || e[i].own > kParameters) return -1;
    const U from = e[i].root ? e[i].root : e[i].own ? roots[V(e[i].caller) * kParameters + e[i].own - 1] : 0;
    U& cell = roots[V(e[i].callee) * kParameters + e[i].to];
    if (!from || cell == from || cell == kSeveral) continue;
    cell = cell ? kSeveral : from;
    ++changed;
  }
  data[4] = changed;
  return int32_t(changed);
}

// REG-MEMBER-DELEGATE (tests/pinpoint-3d-generic.test.mjs). Bounded
// direct edges only. One-instruction B thunks are ordinary tail edges and
// consume one hop. A caller with seven calls never inherits a score, even
// when the relevant call is first. Edges are ordered by caller.
struct Edge {
  U caller, callee, displacement;
  uint16_t site;
  uint8_t selector, flags; // K+1 or sentinel, forwarding bits | (calls << 1) | tail
  U calls() const { return (flags >> 1) & 7; }
  double weight() const { return flags & 1 ? .8 : .65; }
};
static_assert(sizeof(Edge) == 16);
template<class T> U lower_bound(const T* rows, U count, U function) {
  U lo = 0, hi = count;
  while (lo < hi) {
    const U mid = (lo + hi) / 2;
    if (rows[mid].function < function) lo = mid + 1; else hi = mid;
  }
  return lo;
}
bool valid_edges(const Edge* edges, U n) {
  U run = 0;
  for (U i = 0; i < n; ++i) {
    const auto& e = edges[i];
    if (i && edges[i-1].caller > e.caller) return false;
    run = i && edges[i-1].caller == e.caller ? run + 1 : 1;
    // T1-M2 (test_member_analysis_native.cpp): a filtered table can omit
    // calls, but two sites cannot both claim to be the caller's only call.
    if (run > e.calls() || (run > 1 && (edges[i-1].calls() != e.calls() || edges[i-1].site >= e.site))) return false;
    // T1-M2: even a uint16_t site of 16384 is outside every scanned function.
    if (e.site >= kMaxFunctionWords || run > 6 ||
        e.selector > kOutOfRangeSelector || e.displacement > kMaxDisplacement) return false;
    // T1-B5 (test_member_analysis_native.cpp): an unrepresentable X0
    // cannot also be forwarded, displaced or passed by a bare thunk.
    if ((e.flags & kBadX0) && ((e.flags & (kForwardsX0 | kThunk)) || e.displacement)) return false;
    if ((e.displacement && !(e.flags & kForwardsX0)) || (e.selector && (e.flags & kForwardsX1))) return false;
    // A one-instruction thunk is just B at site zero, forwarding both arguments.
    if ((e.flags & kThunk) && (e.flags != (kThunk | kForwardsX0 | kForwardsX1 | 3) ||
                              e.site || e.selector || e.displacement)) return false;
  }
  return true;
}
template<class Visit> void paths(const Edge* edges, U n, const Edge& e, Visit visit) {
  // T1-B5 (tests/pinpoint-3d-generic.test.mjs): SUB #16 followed by
  // ADD #16 must not be scored as +16. Reject a bad offset at either hop.
  if (e.calls() > 6 || e.caller == e.callee || (e.flags & kBadX0)) return;
  visit(e.callee, e.weight(), e.displacement, e.selector);
  U lo = 0, hi = n;
  while (lo < hi) {
    const U mid = (lo + hi) / 2;
    if (edges[mid].caller < e.callee) lo = mid + 1; else hi = mid;
  }
  for (; lo < n && edges[lo].caller == e.callee; ++lo) {
    const Edge& next = edges[lo];
    if (next.calls() > 6 || next.callee == e.caller || next.callee == next.caller || (next.flags & kBadX0)) continue;
    // T1-B5 (tests/pinpoint-3d-generic.test.mjs): +16 then +16
    // reaches +32. A replaced X0 breaks that path. A replaced X1 must
    // not turn a known incompatible selector into unrestricted credit.
    if (e.displacement && !(next.flags & kForwardsX0)) continue;
    const U total = e.displacement + next.displacement;
    if (total > kMaxDisplacement) continue;
    U selector = next.selector;
    if (!selector && e.selector)
      selector = next.flags & kForwardsX1 ? e.selector : kOutOfRangeSelector;
    visit(next.callee, e.weight() * next.weight(), total, selector);
  }
}

// header: [0] writes, [1] binds, [2] result capacity, [3] edges.
// Writes ascend by function. The optional edge table follows the order arrays.
int32_t rank(U* data, U size) {
  const U writes = data[0], binds = data[1], capacity = data[2];
  const U edge_count = data[3];
  const V extra = edge_count ? V(edge_count) * sizeof(Edge) + V(writes) * 4 : 0;
  const V want = 32 + extra + V(writes) * sizeof(Write) + V(binds) * (sizeof(Bind) + 16) + V(kOffsets) * 4 + V(capacity) * sizeof(Result);
  if (want != size) return -1;
  auto* p = reinterpret_cast<uint8_t*>(data + 8);
  const auto* w = reinterpret_cast<const Write*>(p); p += V(writes) * sizeof(Write);
  const auto* b = reinterpret_cast<const Bind*>(p); p += V(binds) * sizeof(Bind);
  auto* crowd = reinterpret_cast<double*>(p); p += V(binds) * 8;
  auto* out = reinterpret_cast<Result*>(p); p += V(capacity) * sizeof(Result);
  const auto* counts = reinterpret_cast<const U*>(p); p += V(kOffsets) * 4;
  auto* order = reinterpret_cast<U*>(p);                             // fields, then keyed calls
  for (U i = 1; i < writes; ++i) if (w[i].function < w[i-1].function) return -1;
  U fields = 0, calls = 0;
  U* keyed = order + binds;
  const auto* edges = reinterpret_cast<const Edge*>(keyed + binds);
  if (!valid_edges(edges, edge_count)) return -1;
  for (U i = 0; i < binds; ++i) { crowd[i] = 0; if (b[i].kind) keyed[calls++] = i; else order[fields++] = i; }
  sort_rows(order, fields, [&](U x, U y) { return b[x].place != b[y].place ? b[x].place < b[y].place : x < y; });
  const auto each = [&](const Write& row, auto visit) {
    U lo = 0, hi = fields;
    while (lo < hi) { const U mid = (lo + hi) / 2; if (b[order[mid]].place < row.place) lo = mid + 1; else hi = mid; }
    for (; lo < fields && b[order[lo]].place == row.place; ++lo) {
      const U i = order[lo];
      if (!same_field(b[i], row)) continue;
      const double a = affinity(b[i], row, counts);
      if (a > .12) visit(i, a);
    }
  };
  for (U i = 0; i < writes; ++i) if (w[i].mod & 15) each(w[i], [&](U j, double a) { crowd[j] += a; });
  // REG-MEMBER-KEYED (tests/member-label-rank.test.mjs): add_money() is
  // set("money", get("money") + n) with no field at all. One key handed to two
  // different callees is a store; the caller passing a computed value updates it.
  sort_rows(keyed, calls, [&](U x, U y) {
    if (b[x].label != b[y].label) return b[x].label < b[y].label;
    return x < y;
  });
  U updates = 0;
  for (U i = 0; i < calls;) {
    U j = i;
    bool several = false;
    for (; j < calls && b[keyed[j]].label == b[keyed[i]].label; ++j) several |= b[keyed[j]].link != b[keyed[i]].link;
    for (; i < j; ++i) if (several && b[keyed[i]].computed) keyed[updates++] = keyed[i];
  }
  sort_rows(keyed, updates, [&](U x, U y) { return b[x].function != b[y].function ? b[x].function < b[y].function : x < y; });
  U count = 0, k = 0;
  for (U i = 0; i < writes || k < updates;) {
    const U function = k < updates && (i >= writes || b[keyed[k]].function < w[i].function) ? b[keyed[k]].function : w[i].function;
    Best best;
    for (; i < writes && w[i].function == function; ++i) {
      const double g = change(w[i]);
      each(w[i], [&](U j, double a) {
        const double crowded = 1 / (1 + (crowd[j] > 3 ? crowd[j] - 3 : 0) / 6);
        best.add(b[j].weight * a * g * crowded, b[j].label, j, w[i].site, 0);
      });
    }
    for (; k < updates && b[keyed[k]].function == function; ++k)
      best.add(.7 * b[keyed[k]].weight, b[keyed[k]].label, keyed[k], U(b[keyed[k]].place), 1);
    Result r;
    if (!best.result(function, r)) continue;
    if (count == capacity) return -2;
    out[count++] = r;
  }
  // Only direct evidence can seed propagation. A specialized offset is
  // evidence for that path alone, not for every caller of the same writer.
  const U direct = count;
  auto* specialized = reinterpret_cast<U*>(const_cast<Edge*>(edges + edge_count));
  if (edge_count) __builtin_memset(specialized, 0, writes * 4);
  U budget = 1u << 20;
  for (U h = 0; h < edge_count;) {
    const U caller = edges[h].caller;
    const U known = lower_bound(out, direct, caller);
    Result best{};
    do {
      const auto& edge = edges[h];
      paths(edges, edge_count, edge, [&](U leaf, double weight, U sub, U selector) {
        const U hit = lower_bound(out, direct, leaf);
        const bool matched = hit < direct && out[hit].function == leaf;
        // T1-B5 (tests/pinpoint-3d-generic.test.mjs): a match at 48
        // does not apply to 48 + 16*i for i=1. Recheck each write before
        // crediting a path with a known selector or subobject.
        if (!sub && !selector && matched && !out[hit].kind) {
          const auto& r = out[hit];
          if (weight * r.points > best.points) best = {weight * r.points, caller, edge.site, r.bind, 2};
          return;
        }
        if (!sub && !selector) return;
        const U start = lower_bound(w, writes, leaf);
        for (U j = start; j < writes && w[j].function == leaf; ++j) {
          if (!budget) { data[5] = 1; return; }
          --budget;
          Write projected = w[j];
          const U scale = projected.flags >> 4;
          // #10229/5077962433 (tests/pinpoint-3d-generic.test.mjs):
          // X0+16 then [X0 + X2*4 + 48] has base 64 even without an X1
          // selector. An unproven indexed base cannot reuse a hit at 48.
          if (sub && !scale && (projected.flags & Indexed) && projected.parameter != 1) continue;
          if (scale || (sub && projected.parameter == 1)) {
            // A known large selector cannot identify any scaled field.
            // Unindexed writers may still take that constant as an amount.
            if (scale && (!selector || selector == kOutOfRangeSelector || scale > kMaxScale)) continue;
            const U delta = sub + (scale ? (selector - 1) << (scale - 1) : 0);
            if (delta > kMaxDisplacement || projected.place > kMaxDisplacement - delta) continue;
            projected.place += delta;
            if (scale) projected.flags &= Vector;
            projected.root = 0;
            if (!projected.place) continue;
          } else if (!matched || out[hit].kind) continue;
          each(projected, [&](U i, double a) {
            const double points = .8 * b[i].weight * a * change(projected);
            if (points <= 0) return;
            // Preserve the writer's crowd penalty as an upper bound.
            const double credit = matched && out[hit].points < points ? out[hit].points : points;
            if (credit * weight > best.points) best = {credit * weight, caller, edge.site, i, 2};
            if (matched) return; // retain the original writer exactly once
            if (!specialized[start]) {
              if (count == capacity) { data[5] = 1; return; }
              specialized[start] = ++count;
              out[count - 1] = {};
            }
            auto& writer = out[specialized[start] - 1];
            if (points > writer.points) writer = {points, leaf, projected.site, i, 0};
          });
        }
      });
    } while (++h < edge_count && edges[h].caller == caller);
    if (!best.points || (known < direct && out[known].function == caller)) continue;
    const U own = lower_bound(w, writes, caller);
    if (own < writes && w[own].function == caller) continue; // never credit a writer twice
    if (count == capacity) { data[5] = 1; continue; }
    out[count++] = best;
  }
  // REG-MEMBER-SCALE (tests/member-label-rank.test.mjs): how close a label
  // stands to its field depends on the compiler, not on the writer. Compare
  // writers with the best one of this program (credits 0.36, Exp 0.97), but
  // let a program with only faint pairs (below 0.2) stay faint.
  double top = kClear;
  for (U i = 0; i < count; ++i) if (out[i].points > top) top = out[i].points;
  for (U i = 0; i < count; ++i) out[i].points *= kPoints / top;
  data[4] = count;
  return int32_t(count);
}

struct Shape { U function, site; float score; U flags; };
struct Caller { U function, site; };
struct Hint { U function; float weight; U kind, text; };       // the function has a text, or is called by one that has
struct Lead { double points; U row, hint; };
static_assert(sizeof(Shape) == 16 && sizeof(Hint) == 16 && sizeof(Lead) == 16 && sizeof(Caller) == 8);
// OtherText: its callers name another quantity beside the call. FieldText: rank() (op 1) found the value it changes beside a label.
enum HintKind : U { OwnText, CallerText, OtherText, FieldText };

// REG-MEMBER-CONTEXT (tests/member-shape.test.mjs): the form says that a value
// changes, not which. pickup() prints "+%d gold" and calls give(n);
// give() itself has no text. A quantity named in the function or in a direct
// caller tells money from hit points. Both count alike, in the units of kShape.
constexpr float kContext = 2;
// REG-MEMBER-JOINT (tests/member-joint-answer.test.mjs): the label beside the
// field and the form of the change were two lists, each with the same points for
// its best row. A game over screen that copies the score beside "Score %d" came
// before add_score(n), whose field the same screen reads. One sum orders both.
// Among 152 questions about 82 programs with known functions, the first form
// that something ties to the quantity was right 35 times without the label and
// 41 with it (counted before faint labels were no tie); from 1.2 to 1.6 the weight
// gives 40 or 41.
constexpr float kFieldText = 1.4f;
float context(U function, const Hint* h, U hints, U& strongest, bool& tied) {
  U lo = 0, hi = hints;
  while (lo < hi) { const U mid = (lo + hi) / 2; if (h[mid].function < function) lo = mid + 1; else hi = mid; }
  float best[4] = {};
  U source[4] = {};
  for (; lo < hints && h[lo].function == function; ++lo) if (h[lo].weight > best[h[lo].kind]) {
    best[h[lo].kind] = h[lo].weight;
    source[h[lo].kind] = lo + 1;
  }
  strongest = source[OwnText] ? source[OwnText] : source[CallerText];
  // A faint label (the clearest of the program has 1) is no tie. In YWP a function
  // with .09 from the picture 「all_num_hp01_」 was the answer for the hit points.
  tied = strongest || best[FieldText] >= kClear;
  // What stands beside the field itself says more than the words of its callers.
  if (best[FieldText] > 0) best[OtherText] = 0;
  return kContext * (best[OwnText] + best[CallerText] - best[OtherText] + kFieldText * best[FieldText]);
}

// REG-MEMBER-LEADS (tests/member-shape.test.mjs): thousands of functions of a
// large program change some field. Only the clearest forms may enter a list,
// and always below a saved key or a label, which say what the field means.
// #10227 + #10229 (test_member_analysis_native::context_and_caller):
// [0] shapes, [1] capacity, [2] hints, [3] edges. Shapes and hints ascend
// by function. Shape scores are updated in place. After the leads, optional
// edges and caller records keep the writer's hint separate from a relay.
// Out: [4] rows, [5] 1 + the row that answers the question, 0 without one: the
// first form that a text or a label ties to the quantity (REG-MEMBER-JOINT).
int32_t leads(U* data, U size) {
  const U count = data[0], capacity = data[1], hints = data[2];
  const U edge_count = data[3];
  const V extra = edge_count ? V(edge_count) * sizeof(Edge) + V(capacity) * sizeof(Caller) : 0;
  if (32 + extra + V(count) * sizeof(Shape) + V(hints) * sizeof(Hint) + V(capacity) * sizeof(Lead) != size) return -1;
  auto* s = reinterpret_cast<Shape*>(data + 8);
  const auto* h = reinterpret_cast<const Hint*>(s + count);
  auto* out = reinterpret_cast<Lead*>(const_cast<Hint*>(h + hints));
  for (U i = 0; i < hints; ++i) if (h[i].kind > FieldText || !(h[i].weight >= 0 && h[i].weight <= 1) || (i && h[i].function < h[i - 1].function)) return -1;
  const auto before = [&](U a, U b) {
    return s[a].score != s[b].score ? s[a].score > s[b].score : s[a].function < s[b].function;
  };
  U used = 0, answer = kOther, answer_hint = 0;
  for (U i = 0; i < count; ++i) {
    U hint = 0;
    bool tied = false;
    if (hints) s[i].score += context(s[i].function, h, hints, hint, tied);
    if (tied && (answer == kOther || before(i, answer))) { answer = i; answer_hint = hint; }
    if (used == capacity && (!used || !before(i, out[used - 1].row))) continue;
    U at = used < capacity ? used++ : used - 1;
    for (; at && before(i, out[at - 1].row); --at) out[at] = out[at - 1];
    out[at] = {0, i, hint};
  }
  for (U i = 0, place = 0; i < used; ++i) {
    // Equal forms are equally likely: they share the place of the first one.
    if (i && s[out[i].row].score != s[out[i - 1].row].score) place = i;
    out[i].points = kLead / (1 + place / kLeadHalf);
  }
  // Clearer forms that nothing ties to the quantity must not push the answer out
  // of the list: openmw's setLevel() is the 17th form, and got 24 points for it.
  if (answer != kOther && used) {
    U at = 0;
    while (at < used - 1 && out[at].row != answer) ++at;
    const Lead chosen{kLead, answer, answer_hint};
    for (; at; --at) out[at] = out[at - 1];
    out[0] = chosen;
  }
  if (edge_count) {
    const auto* edges = reinterpret_cast<const Edge*>(out + capacity);
    if (capacity > 64 || !valid_edges(edges, edge_count)) return -1;
    auto* callers = reinterpret_cast<Caller*>(const_cast<Edge*>(edges + edge_count));
    Lead direct[64];
    const U n = used;
    for (U i = 0; i < n; ++i) {
      direct[i] = out[i];
      callers[i] = {s[out[i].row].function, s[out[i].row].site};
    }
    for (U h = 0; h < edge_count;) {
      const U caller = edges[h].caller;
      Lead best{};
      U site = 0;
      do {
        const auto& e = edges[h];
        paths(edges, edge_count, e, [&](U leaf, double weight, U, U) {
          for (U j = 0; j < n; ++j) {
            const auto& form = s[direct[j].row];
            if (form.function == leaf && (form.flags & 3) && direct[j].points * weight > best.points) {
              best = {direct[j].points * weight, direct[j].row, 0};
              site = e.site;
            }
          }
        });
      } while (++h < edge_count && edges[h].caller == caller);
      if (!best.points || (used == capacity && best.points <= out[used-1].points)) continue;
      bool known = false;
      for (U j = 0; j < n; ++j) known |= s[direct[j].row].function == caller;
      if (known) continue;
      // REG-MEMBER-DELEGATE (tests/pinpoint-3d-generic.test.mjs):
      // seventy relays of one leaf used to evict every weaker assignment.
      // Fill free slots, but reserve 15/16 of a full list for direct stores.
      U at = used;
      if (used < capacity) ++used;
      else {
        U writers = 0, weakestCaller = used;
        for (U j = 0; j < used; ++j) {
          if (callers[j].function == s[out[j].row].function) ++writers;
          else weakestCaller = j;
        }
        at = writers > capacity - capacity / 16 ? used - 1 : weakestCaller;
        if (at == used || best.points <= out[at].points) continue;
      }
      for (; at && best.points > out[at-1].points; --at) { out[at] = out[at-1]; callers[at] = callers[at-1]; }
      out[at] = best; callers[at] = {caller, site};
    }
  }
  data[4] = used;
  data[5] = 0;
  for (U i = 0; i < used && !data[5]; ++i) if (out[i].row == answer) data[5] = i + 1;
  return int32_t(used);
}

// ---- op 4: who is called by code that names the quantity ----
struct Mention { U function, site; float weight; U text; };
struct Called { U function, site, callee, callers; };   // callers: functions of the whole program that call it
static_assert(sizeof(Mention) == 16 && sizeof(Called) == 16);

// REG-MEMBER-HELPER (tests/member-masked-value.test.mjs): the function with
// "tutorial_money" also calls allocators and setters that 132 functions use.
// They changed "a stored value" and stood above the one that adds the money.
// A callee takes the word of its callers only when they are a fair part of them.
constexpr double kShare = 8;
// REG-MEMBER-NEAREST (tests/member-masked-value.test.mjs): one battle routine
// prints "HP" in one block and "+%d gold" in another. add(gold, n) right beside
// the second became the first answer for HP. The nearest text describes a call,
// and a text far from it says half as much. Callers that name another quantity
// win only when they are clearly stronger.
constexpr U kBeside = 64;                // words
constexpr float kFar = .5f, kClearly = 1.5f;
// header: [0] mentions, [1] calls, both ascending by function; [2] result
// capacity = calls. Calls are sorted by callee in place. Then Hint rows.
int32_t called_hints(U* data, U size) {
  const U mentions = data[0], calls = data[1];
  if (data[2] != calls || 32 + (V(mentions) + V(calls) * 2) * 16 != size) return -1;
  const auto* t = reinterpret_cast<const Mention*>(data + 8);
  auto* c = reinterpret_cast<Called*>(const_cast<Mention*>(t + mentions));
  auto* out = reinterpret_cast<Hint*>(c + calls);
  for (U i = 1; i < mentions; ++i) if (t[i].function < t[i - 1].function) return -1;
  for (U i = 1; i < calls; ++i) if (c[i].function < c[i - 1].function) return -1;
  U from = 0;
  for (U i = 0; i < calls; ++i) {
    while (from < mentions && t[from].function < c[i].function) ++from;
    Hint own{c[i].callee, 0, CallerText, kOther}, other{c[i].callee, 0, OtherText, kOther};
    U near = kOther, rival = kOther;
    for (U k = from; k < mentions && t[k].function == c[i].function; ++k) {
      const U apart = t[k].site > c[i].site ? t[k].site - c[i].site : c[i].site - t[k].site;
      const float weight = t[k].weight * (apart <= kBeside ? 1 : kFar);
      Hint& hint = t[k].text == kOther ? other : own;
      U& nearest = t[k].text == kOther ? rival : near;
      if (apart < nearest) nearest = apart;
      if (weight > hint.weight) { hint.weight = weight; hint.text = t[k].text; }
    }
    const bool claimed = rival <= kBeside && rival < near / 2;
    out[i] = own.weight > 0 && !claimed ? own : other;
  }
  // Order by callee, then caller. A hint moves with its call.
  struct Pair { Called call; Hint hint; };
  const auto before = [&](U a, U b) {
    return c[a].callee != c[b].callee ? c[a].callee < c[b].callee : c[a].function < c[b].function;
  };
  const auto swap = [&](U a, U b) {
    const Pair x{c[a], out[a]};
    c[a] = c[b]; out[a] = out[b]; c[b] = x.call; out[b] = x.hint;
  };
  const auto sink = [&](U root, U end) {
    for (;;) {
      U child = root * 2 + 1;
      if (child >= end) return;
      if (child + 1 < end && before(child, child + 1)) ++child;
      if (!before(root, child)) return;
      swap(root, child); root = child;
    }
  };
  for (U i = calls / 2; i--;) sink(i, calls);
  for (U end = calls; end > 1;) { swap(0, --end); sink(0, end); }
  U count = 0;
  for (U i = 0; i < calls;) {
    const U callee = c[i].callee, callers = c[i].callers;
    Hint best[2] = {{callee, 0, CallerText, kOther}, {callee, 0, OtherText, kOther}};
    U named[2] = {}, last[2] = {kOther, kOther};
    for (; i < calls && c[i].callee == callee; ++i) {
      if (!(out[i].weight > 0)) continue;
      const U k = out[i].kind == OtherText;
      if (c[i].function != last[k]) { ++named[k]; last[k] = c[i].function; }
      if (out[i].weight > best[k].weight) best[k] = out[i];
    }
    for (U k = 0; k < 2; ++k) {
      const double share = callers ? kShare * named[k] / callers : 1;
      if (share < 1) best[k].weight *= float(share);
    }
    const Hint& hint = best[best[1].weight > kClearly * best[0].weight];
    if (hint.weight > 0) out[count++] = hint;
  }
  data[4] = count;
  return int32_t(count);
}

// ---- ops 5 and 6: where a named value grows ----
// REG-MEMBER-GROWS (tests/member-masked-value.test.mjs): earn(money, n) is found
// through the bonus texts, but a battle calls it every frame without any text.
// That caller is the place a player asks for, so it follows the writer.
enum FormFlag : U { Adds = 1, Subtracts = 2, AmountFirst = 8, AmountSecond = 16, Real = 512 };
// op 5: the leads whose callers are worth a row. word: HintKind + 1, 0 without one.
// relayed: the lead itself only calls the writer.
struct Named { U callers, flags, word, relayed; };
struct Writer { U row, amount; };                       // amount: its register, or kOther
static_assert(sizeof(Named) == 16 && sizeof(Writer) == 8);
constexpr U kWriters = 4, kMostCallers = 16;
int32_t writers(U* data, U size) {
  const U n = data[0];
  if (32 + V(n) * sizeof(Named) + kWriters * sizeof(Writer) != size) return -1;
  const auto* r = reinterpret_cast<const Named*>(data + 8);
  auto* out = reinterpret_cast<Writer*>(const_cast<Named*>(r + n));
  U count = 0;
  for (U i = 0; i < n && count < kWriters; ++i) {
    const auto& x = r[i];
    if (x.word != CallerText + 1 || x.relayed || !(x.flags & (Adds | Subtracts)) || x.callers > kMostCallers) continue;
    // REG-MEMBER-PAYMENT: only these two registers are recorded. A real number
    // is in S0, not X0.
    const U by = x.flags & (AmountFirst | AmountSecond | Real);
    out[count++] = {i, by == AmountFirst ? 0u : by == AmountSecond ? 1u : kOther};
  }
  data[4] = count;
  return int32_t(count);
}

// op 6: [0] leads, best first, [1] calls of the writers among them, ascending by
// function, [2] capacity of the list. The calls are sorted in place, as the
// writer lists them: without a text of their own first, payments last. Then
// `capacity` Merged rows: an old lead, or the function that makes a call.
struct Listed { double points; U function, relayed; };
struct Handed { U lead, site, function, own; };         // site: with the two bits of CallRow
struct Merged { double points; U lead, call; };
static_assert(sizeof(Listed) == 16 && sizeof(Handed) == 16 && sizeof(Merged) == 16);
constexpr U kNegative = 0x80000000u;
int32_t relays(U* data, U size) {
  const U n = data[0], calls = data[1], capacity = data[2];
  if (capacity > 64 || n > capacity || 32 + (V(n) + calls + capacity) * 16 != size) return -1;
  const auto* r = reinterpret_cast<const Listed*>(data + 8);
  auto* c = reinterpret_cast<Handed*>(const_cast<Listed*>(r + n));
  auto* out = reinterpret_cast<Merged*>(c + calls);
  for (U i = 0; i < n; ++i) if (!(r[i].points >= 0) || (i && r[i].points > r[i - 1].points)) return -1;
  for (U i = 0; i < calls; ++i) if (c[i].lead >= n || (i && c[i].function < c[i - 1].function)) return -1;
  const auto before = [&](const Handed& a, const Handed& b) {
    if (a.lead != b.lead) return a.lead < b.lead;
    if ((a.site ^ b.site) & kNegative) return !(a.site & kNegative);
    if (!a.own != !b.own) return !a.own;
    return a.function != b.function ? a.function < b.function : a.site < b.site;
  };
  const auto sink = [&](U root, U end) {
    for (;;) {
      U child = root * 2 + 1;
      if (child >= end) return;
      if (child + 1 < end && before(c[child], c[child + 1])) ++child;
      if (!before(c[root], c[child])) return;
      const Handed x = c[root]; c[root] = c[child]; c[child] = x; root = child;
    }
  };
  for (U i = calls / 2; i--;) sink(i, calls);
  for (U end = calls; end > 1;) { const Handed x = c[0]; c[0] = c[--end]; c[end] = x; sink(0, end); }
  U used = n;
  bool writer[64] = {};
  for (U i = 0; i < n; ++i) out[i] = {r[i].points, i, kOther};
  for (U i = 0; i < calls; ++i) writer[c[i].lead] = true;
  const auto function = [&](const Merged& m) { return m.call == kOther ? r[m.lead].function : c[m.call].function; };
  const auto direct = [&](const Merged& m) { return m.lead != kOther && !r[m.lead].relayed; };
  for (U i = 0; i < calls; ++i) {
    // A function counts once, and one with a text of its own is listed by that.
    if (c[i].own) continue;
    const double points = r[c[i].lead].points * (c[i].site & kNegative ? .6 : .8);
    U at = 0;
    while (at < used && function(out[at]) != c[i].function) ++at;
    Merged next{points, kOther, i};
    if (at < used) {
      // Another writer, or the row of leads() for the same call, which knows
      // neither the text nor the sign. A function that also changes a value
      // itself keeps its place as a direct one.
      if ((out[at].lead != kOther && writer[out[at].lead]) || (out[at].points >= points && (direct(out[at]) || out[at].call != kOther))) continue;
      next.lead = out[at].lead;
    } else if (used < capacity) ++used;
    else {
      // REG-MEMBER-DELEGATE (tests/pinpoint-3d-generic.test.mjs): callers never
      // take more than 1/16 of a full list from functions that change the value.
      U directs = 0, weakest = used;
      for (U k = 0; k < used; ++k) if (direct(out[k])) ++directs; else weakest = k;
      at = directs > capacity - capacity / 16 ? used - 1 : weakest;
      if (at == used || points <= out[at].points) continue;
    }
    for (; at && points > out[at - 1].points; --at) out[at] = out[at - 1];
    for (; at + 1 < used && points < out[at + 1].points; ++at) out[at] = out[at + 1];
    out[at] = next;
  }
  data[4] = used;
  return int32_t(used);
}
}  // namespace

extern "C" {
HEX_WASM_EXPORT("hex_member_rank")
int32_t hex_member_rank(uint32_t* data, uint32_t size, uint32_t op) {
  if (!data || (reinterpret_cast<uintptr_t>(data) & 7) || size < 32) return -1;
  return op == 0 ? match(data, size) : op == 1 ? rank(data, size) : op == 2 ? resolve(data, size) : op == 3 ? leads(data, size) :
    op == 4 ? called_hints(data, size) : op == 5 ? writers(data, size) : op == 6 ? relays(data, size) : -1;
}
}
