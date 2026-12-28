#include "hex_abi.hpp"

#include <stddef.h>
#include <stdint.h>

// Policy for the evidence recorded by member_scan.cpp: which texts are a label
// for a quantity, and how strongly a function that changes the field next to
// such a label answers the question. The manual and automatic rankings share
// it. Quantity words arrive from the host (js/analysis/quantity-words.js).
namespace {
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
  void hide(const Term& t) {
    if (t.text[0] < 0x80) return;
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
      hit = {i, term.quantity, label.clarity * role, -1, -1, -1, label.key};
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
enum RowFlag : uint8_t { Vector = 1, Global = 2 };
constexpr U kOffsets = 16384;
constexpr U kLabels = 64;
constexpr double kPoints = 55, kClear = .2;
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

// header: [0] writes, [1] binds, [2] result capacity. Writes ascend by function.
int32_t rank(U* data, U size) {
  const U writes = data[0], binds = data[1], capacity = data[2];
  const V want = 32 + V(writes) * sizeof(Write) + V(binds) * (sizeof(Bind) + 16) + V(kOffsets) * 4 + V(capacity) * sizeof(Result);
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
struct Hint { U function; float weight; U kind, text; };       // the function has a text, or is called by one that has
struct Lead { double points; U row, hint; };
static_assert(sizeof(Shape) == 16 && sizeof(Hint) == 16 && sizeof(Lead) == 16);
enum HintKind : U { OwnText, CallerText };

// REG-MEMBER-CONTEXT (tests/member-shape.test.mjs): the form says that a value
// changes, not which. pickup() prints "+%d gold" and calls give(n);
// give() itself has no text. A quantity named in the function or in a direct
// caller tells money from hit points. Both count alike, in the units of kShape.
constexpr float kContext = 2;
float context(U function, const Hint* h, U hints, U& strongest) {
  U lo = 0, hi = hints;
  while (lo < hi) { const U mid = (lo + hi) / 2; if (h[mid].function < function) lo = mid + 1; else hi = mid; }
  float best[2] = {};
  U source[2] = {};
  for (; lo < hints && h[lo].function == function; ++lo) if (h[lo].weight > best[h[lo].kind]) {
    best[h[lo].kind] = h[lo].weight;
    source[h[lo].kind] = lo + 1;
  }
  strongest = source[OwnText] ? source[OwnText] : source[CallerText];
  return kContext * (best[OwnText] + best[CallerText]);
}

// REG-MEMBER-LEADS (tests/member-shape.test.mjs): thousands of functions of a
// large program change some field. Only the clearest forms may enter a list,
// and always below a saved key or a label, which say what the field means.
// header: [0] shapes, [1] result capacity, [2] hints. Shapes and hints ascend
// by function. The scores of the shapes are updated in place.
int32_t leads(U* data, U size) {
  const U count = data[0], capacity = data[1], hints = data[2];
  if (32 + V(count) * sizeof(Shape) + V(hints) * sizeof(Hint) + V(capacity) * sizeof(Lead) != size) return -1;
  auto* s = reinterpret_cast<Shape*>(data + 8);
  const auto* h = reinterpret_cast<const Hint*>(s + count);
  auto* out = reinterpret_cast<Lead*>(const_cast<Hint*>(h + hints));
  for (U i = 0; i < hints; ++i) if (h[i].kind > CallerText || !(h[i].weight >= 0 && h[i].weight <= 1) || (i && h[i].function < h[i - 1].function)) return -1;
  const auto before = [&](U a, U b) {
    return s[a].score != s[b].score ? s[a].score > s[b].score : s[a].function < s[b].function;
  };
  U used = 0;
  for (U i = 0; i < count; ++i) {
    U hint = 0;
    if (hints) s[i].score += context(s[i].function, h, hints, hint);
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
  data[4] = used;
  return int32_t(used);
}
}  // namespace

extern "C" {
HEX_WASM_EXPORT("hex_member_rank")
int32_t hex_member_rank(uint32_t* data, uint32_t size, uint32_t op) {
  if (!data || (reinterpret_cast<uintptr_t>(data) & 7) || size < 32) return -1;
  return op == 0 ? match(data, size) : op == 1 ? rank(data, size) : op == 2 ? resolve(data, size) : op == 3 ? leads(data, size) : -1;
}
}
