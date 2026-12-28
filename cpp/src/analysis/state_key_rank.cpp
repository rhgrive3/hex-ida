#include "hex_abi.hpp"

#include <stddef.h>
#include <stdint.h>

// Admission and rank weights for the pairs found by state_key_scan.cpp.
// Both the manual and automatic rankings use these results, so neither path
// owns a second copy of the policy. Names are matched to a goal by the shared
// field dictionary, never here.
namespace {
using U = uint32_t;
using V = uint64_t;

constexpr U kMinCells = 3;            // as in REG-STATE-KEY-PAIR
constexpr U kMaxItems = 4096;
constexpr U kMaxCells = 4096;

enum AccessFlag : U { Read = 1, Write = 2, Escapes = 4, Reset = 8, Update = 16, Serializer = 32 };

struct Bind {
  V base;
  int32_t off;
  U span, kind, function, length, item;   // item: out, one-based; 0 rejected
  uint8_t text[40];
};
struct Item { U row, cell; };
struct Row { U function, site, cell, flags; double points; U named, writers; double lr; };
static_assert(sizeof(Bind) == 72 && sizeof(Item) == 8 && sizeof(Row) == 40);

inline bool same_text(const Bind& a, const Bind& b) {
  if (a.length != b.length) return false;
  for (U i = 0; i < a.length; ++i) if (a.text[i] != b.text[i]) return false;
  return true;
}
inline bool same_cell(const Bind& a, const Bind& b) {
  return a.kind == b.kind && a.off == b.off && a.base == b.base;
}
// REG-STATE-KEY-NAME (tests/state-key-scan.test.mjs): asset paths
// ("ui/score.png"), formats ("score=%d") and prose are arguments next to a
// field as well, but none of them names it. A saved key is one identifier.
bool identifier(const Bind& b) {
  if (b.length < 2 || b.length > sizeof(b.text)) return false;
  for (U i = 0; i < b.length; ++i) {
    const uint8_t c = b.text[i], lower = c | 32;
    if (!((lower >= 'a' && lower <= 'z') || c == '_' || (i && c >= '0' && c <= '9'))) return false;
  }
  return true;
}

// REG-STATE-KEY-AMBIGUOUS (tests/state-key-scan.test.mjs): a table that
// attaches "left","right" to one field, or "id" to every field of a record,
// does not say which value is which. Drop the cell or the key, not the table.
int32_t select(Bind* rows, U n, Item* items) {
  for (U i = 0; i < n; ++i) rows[i].item = 0;
  U count = 0, cells = 0;
  for (U first = 0; first < n;) {
    U last = first;
    while (last < n && rows[last].function == rows[first].function) ++last;
    if (last < n && rows[last].function < rows[first].function) return -1;
    U kept = 0;
    for (U i = first; i < last; ++i) {
      const auto& a = rows[i];
      if (!identifier(a)) continue;
      U places = 1;
      bool valid = true;
      for (U j = first; j < last && valid; ++j) {
        const auto& b = rows[j];
        if (j == i || !identifier(b)) continue;
        const bool cell = same_cell(a, b), text = same_text(a, b);
        if (cell && !text) valid = false;
        if (cell && text && j < i) valid = false;            // repeated pair
        if (text && !cell && ++places > 2) valid = false;
      }
      if (valid) { rows[i].item = 1; ++kept; }
    }
    if (kept < kMinCells) for (U i = first; i < last; ++i) rows[i].item = 0;
    for (U i = first; i < last; ++i) if (rows[i].item) {
      rows[i].item = 0;
      U cell = 0xffffffffu, at = count;
      for (U k = 0; k < count; ++k) if (same_cell(rows[items[k].row], rows[i])) {
        cell = items[k].cell;
        if (same_text(rows[items[k].row], rows[i])) { at = k; break; }
      }
      if (at == count) {
        if (count == kMaxItems) continue;
        if (cell == 0xffffffffu) cell = cells++;
        items[count++] = {i, cell};
      } else if (rows[items[at].row].span < rows[i].span) rows[items[at].row].span = rows[i].span;
      rows[i].item = at + 1;
    }
    first = last;
  }
  return static_cast<int32_t>(count);
}

constexpr double kNamesTheGoal = 0.25;  // evidence.js NAMES_THE_GOAL

// The function that changes a named value is a better answer than the code
// that prints or saves it. A reader-writer has to stay ahead of a screen that
// merely shows two matching labels in a matching class (20+12+18+5 points).
// Three corrections, each with a regression in tests/state-key-scan.test.mjs:
// REG-STATE-KEY-SWEEP: a routine storing to seven named fields (reset, copy,
//   re-encrypt) "writes" each of them. Divide its vote among them.
// REG-STATE-KEY-CONSTANT: a static table of 94 std::string constants pairs
//   every literal with a global too. Nothing else ever writes those cells, so
//   they are not state and give no evidence at all.
// REG-STATE-KEY-COMMON: "count" next to one scratch global written by 39
//   functions does not single out any of them. Divide by the writers.
inline bool dedicated(const Row& r) {
  return (r.flags & (Write | Serializer | Reset)) == Write && r.named <= 3;
}
// `seen` and `writers` are caller-owned scratch, one entry per cell.
int32_t weigh(Row* rows, U n, U* seen, U* total, U cells, U functions) {
  for (U i = 0; i < cells; ++i) seen[i] = total[i] = 0;
  for (U i = 0; i < n; ++i) {
    const auto& r = rows[i];
    if (r.cell >= cells || (i && r.function < rows[i - 1].function)) return -1;
    if ((r.flags & (Write | Serializer)) == Write) ++total[r.cell];
  }
  U epoch = 0;
  for (U first = 0; first < n;) {
    U last = first, named = 0;
    ++epoch;
    while (last < n && rows[last].function == rows[first].function) {
      const auto& r = rows[last++];
      if ((r.flags & Write) && total[r.cell] && seen[r.cell] != epoch) { seen[r.cell] = epoch; ++named; }
    }
    for (; first < last; ++first) rows[first].named = named;
  }
  for (U i = 0; i < cells; ++i) seen[i] = 0;                  // now: dedicated writers
  for (U i = 0; i < n; ++i) if (dedicated(rows[i])) ++seen[rows[i].cell];
  for (U i = 0; i < n; ++i) {
    auto& r = rows[i];
    const U writers = total[r.cell], named = r.named;
    const bool updates = (r.flags & Update) || (r.flags & (Read | Write | Reset)) == (Read | Write);
    double share = named > 2 ? (named < 8 ? 2.0 / named : 0.25) : 1.0;
    if (writers > 3) share *= 3.0 / writers;
    r.writers = writers;
    if (!writers) r.points = 0;
    else if (r.flags & Serializer) r.points = 8;
    else if (r.flags & Write) r.points = share * (updates ? 56 : r.flags & Reset ? 18 : 44);
    else r.points = writers > 3 ? 0 : r.flags & Escapes ? 10 : 6;
    // Likelihood ratio for the pinpoint fusion, on the scale the exclusive
    // labels use there: narrowing N functions to k, discounted for the
    // chance that the key names something else. Only a store identifies.
    r.lr = 0;
    if (dedicated(r) && writers <= 3) {
      const double lr = kNamesTheGoal * functions / seen[r.cell];
      r.lr = lr < 1 ? 1 : lr > 1e5 ? 1e5 : lr;
    }
  }
  return static_cast<int32_t>(n);
}
}  // namespace

extern "C" {
// op 0: n Bind rows grouped by ascending function, then room for n Items.
// Returns accepted unique key/cell items. op 1: n Row, `cells` distinct cells;
// op 0 chooses unambiguous keys, op 1 weighs accesses. `functions` is the
// program's function count. Op 1 fills points, lr, the number of named cells
// the function stores to and the number of functions writing the cell.
HEX_WASM_EXPORT("hex_state_key_rank")
int32_t hex_state_key_rank(uint8_t* data, uint32_t size, uint32_t op, uint32_t n, uint32_t cells,
                           uint32_t functions) {
  if (!data || (reinterpret_cast<uintptr_t>(data) & 7) || !n || n > 65536) return -1;
  if (op == 0) {
    if (size != n * (sizeof(Bind) + sizeof(Item))) return -1;
    return select(reinterpret_cast<Bind*>(data), n, reinterpret_cast<Item*>(data + n * sizeof(Bind)));
  }
  if (op != 1 || cells > kMaxCells || size != n * sizeof(Row) + cells * 8) return -1;
  auto* scratch = reinterpret_cast<U*>(data + n * sizeof(Row));
  return weigh(reinterpret_cast<Row*>(data), n, scratch, scratch + cells, cells, functions);
}
}
