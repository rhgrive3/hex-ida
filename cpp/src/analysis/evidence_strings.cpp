// Which text does the code really use where the string index has a row?
//
// The index cuts sections without a string type (__TEXT,__const, .rodata) at
// every byte that cannot be printed. That is the only cut it can make, and it
// can be wrong on both sides: printable bytes of a number stand before the
// text, and the neighbouring cells of a table read as one text. The references
// of the program say where a text really starts.
#include "hex_abi.hpp"

#if defined(HEX_UNIFIED_WASM)
namespace hex::runtime { Arena* shared_scratch_arena(); }
#endif

namespace {

using U = uint32_t;
using V = uint64_t;
using B = uint8_t;

constexpr U kNone = 0xffffffffu;
constexpr U kMaxCells = 256;       // strings of one Swift table

struct Row {
  V address;
  V site;                          // instruction of the first load or store
  U length;
  U first;                         // offset of the first address taken, or kNone
  U loaded, last;                  // offsets of the first and the last load or store, or kNone
  U odd;                           // an address was taken at an odd offset
  U most;                          // offset of the last address taken, or kNone
};
struct Item {
  Row row;
  U window, window_size;           // bytes of the file from the row on
  U unit;                          // first UTF-16 unit of the text in the index
  U code;                          // ARM64 instruction at row.site, 0 if not known
  U kind, value, first_cell, cells, unused[2];
};
struct Cell { B length, text[15]; };
struct Use {                       // an address taken inside a row
  V target;
  U length;                        // out: bytes of the string there, 0 outside a pool
  U unused;
  U code[12];                      // four instructions before, the one that ends the address, seven after
};
static_assert(sizeof(Row) == 40 && sizeof(Item) == 80 && sizeof(Cell) == 16 && sizeof(Use) == 64);

enum Kind : U { Keep = 0, Drop = 1, CutUtf8 = 2, CutLittle = 3, CutBig = 4, Table = 5 };

bool valid_block(const void* block, [[maybe_unused]] U bytes) {
  const auto at = reinterpret_cast<uintptr_t>(block);
  if (!block || (at & 7u) != 0) return false;
#if defined(HEX_UNIFIED_WASM)
  const auto* a = hex::runtime::shared_scratch_arena();
  if (!a) return false;
  const auto start = reinterpret_cast<uintptr_t>(a->base());
  return at >= start && bytes <= a->used() && at - start <= a->used() - bytes;
#elif defined(__wasm__)
  return V(at) + V(bytes) <= V(__builtin_wasm_memory_size(0)) * 65536ull;
#else
  return true;
#endif
}

// Length of the UTF-8 sequence at s, 0 if there is none.
U sequence(const B* s, U left) {
  const B c = s[0];
  if (c < 0x80) return 1;
  const U n = c >= 0xc2 && c <= 0xdf ? 2 : c >= 0xe0 && c <= 0xef ? 3 : c >= 0xf0 && c <= 0xf4 ? 4 : 0;
  if (!n || n > left) return 0;
  for (U i = 1; i < n; ++i) if ((s[i] & 0xc0) != 0x80) return 0;
  if ((c == 0xe0 && s[1] < 0xa0) || (c == 0xed && s[1] > 0x9f) || (c == 0xf0 && s[1] < 0x90) || (c == 0xf4 && s[1] > 0x8f)) return 0;
  return n;
}

// Characters of printable UTF-8, 0 if the bytes are something else.
U characters(const B* s, U length) {
  U count = 0;
  for (U i = 0; i < length; ++count) {
    if (s[i] == 0x7f || (s[i] < 0x20 && s[i] != '\t' && s[i] != '\n' && s[i] != '\r')) return 0;
    const U n = sequence(s + i, length - i);
    if (!n) return 0;
    i += n;
  }
  return count;
}

// One Swift string of at most 15 bytes: eight in the first word, seven in the
// second, whose top byte is 0xE0 (ASCII) or 0xA0 (other text) + the length.
bool small_string(const B* low, const B* high, Cell* out) {
  const U top = high[7] >> 4, length = high[7] & 15u;
  if (top != 0xe && top != 0xa) return false;
  Cell cell{};
  cell.length = B(length);
  bool ascii = true;
  for (U i = 0; i < 15; ++i) {
    const B c = i < 8 ? low[i] : high[i - 8];
    if ((i < length) != (c != 0)) return false;
    if (c >= 0x80) ascii = false;
    cell.text[i] = c;
  }
  if (length && !characters(cell.text, length)) return false;
  if (ascii != (top == 0xe)) return false;
  if (out) *out = cell;
  return true;
}

// The compiler turns "one of these strings" into two arrays, all first words
// and then all second words.
U swift_table(const B* low, U size) {
  for (U n = 2; n <= kMaxCells; ++n) {
    const U half = n * 8;
    if (size < 2 * half) return 0;
    U filled = 0, i = 0;
    for (; i < n && small_string(low + 8 * i, low + half + 8 * i, nullptr); ++i) filled += (low[half + 8 * i + 7] & 15u) != 0;
    if (i == n && filled >= 2) return n;
  }
  return 0;
}

// A load of one number: up to 4 bytes to a W register, up to 8 to a D register.
// The size that it reads, 0 for the loads that copy text (X, Q and pairs).
U number_size(U code) {
  const bool vector = (code >> 26) & 1u;
  const U size = code >> 30, form = (code >> 27) & 7u;
  if (form == 7) return vector ? ((code >> 23) & 1u ? 0u : 1u << size) : size < 3 ? 1u << size : 0u;
  if (form == 3) return size == 0 ? 4u : vector && size == 1 ? 8u : !vector && size == 2 ? 4u : 0u;   // LDR (literal)
  return 0;
}

void decide(Item& item, const B* bytes, Cell* cells, U capacity, U* used, bool* full) {
  const Row& row = item.row;
  const B* text = bytes + item.window;
  item.kind = Keep;
  U start = row.first != kNone ? row.first : row.loaded;
  if (start == kNone) return;
  const U count = characters(text, row.length);
  if (!count) {
    // REG-EVIDENCE-STRINGS (tests/evidence-strings.test.mjs): a table of
    // numbers read as UTF-16 ("䀀È䈀") has its address taken at an odd offset.
    // No UTF-16 text can start or continue there.
    if (row.odd || (start & 1u)) { item.kind = Drop; return; }
    if (!start) return;
    if (row.length - start < 4) { item.kind = Drop; return; }
    const U little = text[0] | U(text[1]) << 8, big = text[1] | U(text[0]) << 8;
    if (item.unit != little && item.unit != big) return;             // not the bytes that the index has read
    const bool is_big = item.unit != little;
    const U unit = is_big ? text[start + 1] | U(text[start]) << 8 : text[start] | U(text[start + 1]) << 8;
    item.kind = (unit & 0xfc00u) == 0xdc00u ? U(Drop) : is_big ? U(CutBig) : U(CutLittle);
    item.value = start;
    return;
  }
  // REG-EVIDENCE-STRINGS (tests/evidence-strings.test.mjs): LDR S0 reads 0.7,
  // whose bytes are "333?". The type name behind it, "35WazaMovableEffect…",
  // starts after the number, and that code does not use it. An inline copy of
  // a text reads all of it.
  if (row.first == kNone && row.last == start) {
    const U size = number_size(item.code);
    if (size && size < row.length - start) start += size;
  }
  // A text of up to seven bytes fills no cell of the first array: it is whole.
  if (row.first != kNone && !((row.address + start) & 7u) && row.length - start >= 8) {
    if (const U n = swift_table(text + start, item.window_size - start)) {
      if (n > capacity - *used) { *full = true; return; }
      item.kind = Table; item.value = start; item.first_cell = *used; item.cells = n;
      for (U i = 0; i < n; ++i) small_string(text + start + 8 * i, text + start + 8 * (n + i), cells + (*used)++);
      return;
    }
  }
  if (!start) return;
  // REG-EVIDENCE-STRINGS (tests/evidence-strings.test.mjs): the last byte of
  // the float 1.0 is "?", so the index shows "?通信エラー" where the code uses
  // the text one byte later.
  item.kind = characters(text + start, row.length - start) >= 2 ? U(CutUtf8) : U(Drop);
  item.value = start;
}

// rows ascending by address; then the targets of m references, their
// instructions, and one byte each with the kind (0: address taken).
int32_t place(B* data, U total, U n, U m) {
  if (V(n) * sizeof(Row) + V(m) * 17 > total) return -1;
  auto* rows = reinterpret_cast<Row*>(data);
  const auto* targets = reinterpret_cast<const V*>(rows + n);
  const V* sites = targets + m;
  const B* kinds = reinterpret_cast<const B*>(sites + m);
  for (U i = 1; i < n; ++i) if (rows[i].address < rows[i - 1].address) return -1;
  for (U i = 0; i < m; ++i) {
    const V target = targets[i];
    U lo = 0, hi = n;
    while (lo < hi) {
      const U mid = lo + (hi - lo) / 2;
      if (rows[mid].address <= target) lo = mid + 1; else hi = mid;
    }
    if (!lo) continue;
    Row& row = rows[lo - 1];
    const V offset = target - row.address;
    if (offset >= row.length) continue;
    if (!kinds[i]) {
      if (offset < row.first) row.first = U(offset);
      if (row.most == kNone || offset > row.most) row.most = U(offset);
      row.odd |= U(offset & 1);
      continue;
    }
    if (offset < row.loaded) { row.loaded = U(offset); row.site = sites[i]; }
    if (row.last == kNone || offset > row.last) row.last = U(offset);
  }
  return int32_t(n);
}

// n items, capacity cells for the strings of tables, then the bytes. Returns
// how many items were decided before the cells were full.
int32_t texts(B* data, U total, U n, U capacity) {
  const V head = V(n) * sizeof(Item) + V(capacity) * sizeof(Cell);
  if (capacity < kMaxCells || head > total) return -1;
  auto* items = reinterpret_cast<Item*>(data);
  auto* cells = reinterpret_cast<Cell*>(items + n);
  const B* bytes = data + head;
  const U size = U(total - head);
  U used = 0;
  for (U i = 0; i < n; ++i) {
    Item& item = items[i];
    const Row& row = item.row;
    if (item.window > size || item.window_size > size - item.window ||
        row.length < 2 || row.length > item.window_size || (row.first != kNone && row.first >= row.length) ||
        (row.loaded != kNone && row.loaded >= row.length)) return -1;
    bool full = false;
    decide(item, bytes, cells, capacity, &used, &full);
    if (full) return int32_t(i);
  }
  return int32_t(n);
}

// The length passed with an address: MOVZ into the register after the one that
// holds it, in the same call. 0 if there is none. When code selects one of two
// texts, that register holds the second address, and its number is not the
// length: "{invalid syntax}" with 25 instead of 16 bytes.
U passed_length(const U* code) {
  const auto address = [](U word) { return (word & 0xffc00000u) == 0x91000000u || (word & 0x1f000000u) == 0x10000000u; };  // ADD (immediate), ADR, ADRP
  if (!address(code[4])) return 0;
  const U next = (code[4] & 31u) + 1;
  const auto stop = [&](U word) {
    return (word & 0x7c000000u) == 0x14000000u || (word & 0xfe000000u) == 0xd6000000u || (address(word) && (word & 31u) == next);
  };
  const auto length = [&](U word) { return (word & 0x7fe0001fu) == (0x52800000u | next) ? (word >> 5) & 0xffffu : 0u; };
  for (U i = 5; i < 12 && !stop(code[i]); ++i) if (const U n = length(code[i])) return n;
  for (U i = 4; i-- && !stop(code[i]);) if (const U n = length(code[i])) return n;
  return 0;
}

// REG-EVIDENCE-STRINGS (tests/evidence-strings.test.mjs): Rust keeps its texts
// in one run without an end mark, "appNamedomaingameDomain", and passes each
// one as an address and a length. n rows and m uses, both ascending. A row is
// such a pool when a length leads from one used address to the next, and
// another one to a next address or to the end. A number that a call happens to
// pass after a C string does neither.
int32_t pools(B* data, U total, U n, U m) {
  if (V(n) * sizeof(Row) + V(m) * sizeof(Use) > total) return -1;
  const auto* rows = reinterpret_cast<const Row*>(data);
  auto* uses = reinterpret_cast<Use*>(data + n * sizeof(Row));
  U from = 0;
  for (U i = 0; i < n; ++i) {
    const Row& row = rows[i];
    U to = from;
    for (; to < m && uses[to].target - row.address < row.length; ++to)
      if (to > from && uses[to].target < uses[to - 1].target) return -1;
    const V end = row.address + row.length;
    U links = 0;
    bool inner = false;
    V linked = 0;
    for (U k = from; k < to; ++k) {
      Use& use = uses[k];
      use.length = passed_length(use.code);
      const V stop = use.target + use.length;
      if (!use.length || stop > end) { use.length = 0; continue; }
      U lo = k, hi = to;
      while (lo < hi) { const U mid = lo + (hi - lo) / 2; if (uses[mid].target < stop) lo = mid + 1; else hi = mid; }
      const bool start = lo < to && uses[lo].target == stop;
      if (!start && stop != end) continue;
      inner |= start;
      links += use.target != linked;
      linked = use.target;
    }
    if (links < 2 || !inner) for (U k = from; k < to; ++k) uses[k].length = 0;
    // REG-EVIDENCE-SHORTEST (tests/evidence-strings.test.mjs): one function
    // passes "gameScore", another its first four bytes. A reference has an
    // address only, so both would cite "gameScore". The shortest text is what
    // all users of the address have.
    for (U k = from; k < to;) {
      U least = 0, stop = k;
      for (; stop < to && uses[stop].target == uses[k].target; ++stop)
        if (uses[stop].length && (!least || uses[stop].length < least)) least = uses[stop].length;
      for (; k < stop; ++k) if (uses[k].length) uses[k].length = least;
    }
    // A use without a length keeps 0. Where its text ends is not known, and an
    // end at the next used address gave "serialization_failedsrc/lib.rs".
    from = to;
  }
  return from == m ? int32_t(n) : -1;
}

// n lengths, then from the next multiple of eight on the m bytes of the texts.
// A length becomes 0 where the bytes are not a text of at least two characters.
int32_t words(B* data, U total, U n, U m) {
  const V head = (V(n) * 4 + 7) & ~V(7);
  if (head + m != total) return -1;
  auto* lengths = reinterpret_cast<U*>(data);
  const B* text = data + head;
  U left = m;
  for (U i = 0; i < n; ++i) {
    const U length = lengths[i];
    if (length > left) return -1;
    if (characters(text, length) < 2) lengths[i] = 0;
    text += length; left -= length;
  }
  return left ? -1 : int32_t(n);
}

}  // namespace

// op 0: place the references in the rows. op 1: the text at each referenced
// place. op 2: the strings of pools without end marks. op 3: which bytes are a
// text. See js/analysis/evidence-strings.js, which holds the same rules for the JavaScript mode. -1: invalid input.
extern "C" HEX_WASM_EXPORT("hex_evidence_strings")
int32_t hex_evidence_strings(uint8_t* data, uint32_t total, uint32_t op, uint32_t n, uint32_t m) {
  if (!valid_block(data, total) || !n || n > 0x7fffffffu) return -1;
  return op == 0 ? place(data, total, n, m) : op == 1 ? texts(data, total, n, m) : op == 2 ? pools(data, total, n, m)
    : op == 3 ? words(data, total, n, m) : -1;
}
