#include "hex_abi.hpp"
#if defined(HEX_UNIFIED_WASM)
namespace hex::runtime { Arena* shared_scratch_arena(); }
#endif

namespace {
// Snapshots cross async worker calls, so no addresses in the shared arena
// survive an invocation. Layout is shared with auto-control-wasm.js.
enum Command { Init, Order, Step, Finalize, Targets, DeepOrder, VerifyBudget };
enum Slot {
  Total, PerGoal, Field, Location, Function, DeepLimit, Enabled, Classes, Shapes,
  Rtti, HasRanked, Remaining, GoalLeft, Next, Issued, Returned, Hint, Best,
  Alternate1, Alternate2, Related, Used, Examined, FieldRuns, LocationRuns,
  FunctionRuns, PinBase
};
enum Mode { NoMode, FieldMode, LocationMode, FunctionMode };
constexpr unsigned kPinSize = 7, kHeader = PinBase + 3 * kPinSize;
constexpr unsigned kGoals = 256;
bool valid(void* state, uint32_t bytes, uint32_t minimum = kHeader * 8) {
  const uintptr_t addr = reinterpret_cast<uintptr_t>(state);
  if (!addr || (addr & 7) || (bytes & 7) || bytes < minimum || bytes > 1024 * 1024) return false;
#if defined(HEX_UNIFIED_WASM)
  const auto* a = hex::runtime::shared_scratch_arena();
  const uintptr_t base = reinterpret_cast<uintptr_t>(a->base());
  return addr >= base && bytes <= a->used() && addr - base <= a->used() - bytes;
#elif defined(__wasm__)
  return uint64_t(addr) + bytes <= uint64_t(__builtin_wasm_memory_size(0)) * 65536;
#else
  return true;
#endif
}
double budget(double x, double fallback) {
  return __builtin_isfinite(x) && x >= 0 ? x : fallback;
}
double sub(double x, double y) { return x > y ? x - y : 0; }
double least(double x, double y) { return x < y ? x : y; }

// REG-LOCATION-OBJECT (tests/pinpoint-location-object.test.mjs). Flag 2 of
// p[6] marks an offset in an object that nothing identifies. flare: +0x28 at
// 0.98 replaced the function that handles the goal, at 0.97. Such a place
// counts as the weakest ambiguous answer, so a real function goes first.
// REG-NAMED-VALUE-FIRST (tests/goal-more-quantities.test.mjs): 4 marks a function
// chosen for a value changed next to its name. It goes behind a field that
// is known by name and before a place that is not settled either.
double strength(const double* p) {
  if (p[6] == 4) return 0.5;
  return p[6] >= 2 ? least(p[1], 0.35) : p[1];
}

struct Pin {
  const double* p;
  bool usable() const { return p && (p[3] > 0 || p[6] == 4); }
  bool multiple() const {
    return usable() && p[0] == 1 && p[4] == double(FunctionMode) && p[5] >= 2 &&
           p[2] > 0 && p[1] >= 0.99;
  }
  bool settled() const { return usable() && (p[0] >= 2 || multiple()); }
  bool beats(Pin other) const {
    if (!usable()) return false;
    if (!other.usable()) return true;
    const double* q = other.p;
    if (p[0] != q[0]) return p[0] > q[0];
    const double mine = strength(p), theirs = strength(q);
    if (__builtin_fabs(mine - theirs) > 1e-12) return mine > theirs;
    if (p[2] != q[2]) return p[2] > q[2];
    return p[3] > q[3];
  }
};
void step(double* s, unsigned last) {
  if (!last) s[GoalLeft] = s[PerGoal];
  else {
    const double spent = sub(s[Issued], s[Returned]);
    s[Remaining] = sub(s[Remaining], spent);
    s[GoalLeft] = sub(s[GoalLeft], spent);
  }
  const Pin pins[] = {{nullptr}, {s + PinBase}, {s + PinBase + kPinSize}, {s + PinBase + 2*kPinSize}};
  unsigned best = 0;
  // REG-NAMED-VALUE-FIRST: of 27 ambiguous places in 82 programs one was right,
  // of the named first rows beside them three. Such a place does not compete, so
  // that a field at 0.6 still wins over a named value when a place has 0.97.
  const bool named = last == FunctionMode && pins[FunctionMode].p[6] == 4;
  for (unsigned i = 1; i <= last; ++i) {
    if (named && i == LocationMode && pins[i].p[0] <= 1) continue;
    if (pins[i].beats(pins[best])) best = i;
  }
  s[Next] = s[Hint] = s[Best] = 0;
  const bool confirmed_field = best && pins[best].p[0] == 3 && pins[best].p[4] == double(FieldMode);
  const bool locate = s[Shapes] || s[HasRanked];
  for (unsigned mode = last + 1; mode <= FunctionMode && !confirmed_field; ++mode) {
    if (mode == FieldMode ? !s[Classes] : !s[Enabled] || !(locate || (mode == FunctionMode && s[Rtti]))) continue;
    const double purse = least(s[Field + mode - 1], least(s[Remaining], s[GoalLeft]));
    if (!(purse > 0)) continue;
    if (mode == FunctionMode && pins[FieldMode].settled() && !pins[FieldMode].p[6]) s[Hint] = FieldMode;
    s[Next] = mode;
    s[Issued] = purse;
    ++s[FieldRuns + mode - 1];
    return;
  }
  ++s[Examined];
  s[Best] = s[Alternate1] = s[Alternate2] = s[Related] = 0;
  if (!best || !pins[best].p[0]) return;
  s[Best] = best;
  unsigned alt = Alternate1, related = 0;
  for (unsigned i = 1; i <= last; ++i) {
    if (i == best || !pins[i].usable()) continue;
    s[alt++] = i;
    if ((pins[i].p[4] == double(FunctionMode)) != (pins[best].p[4] == double(FunctionMode)) &&
        pins[i].beats(pins[related])) related = i;
  }
  s[Related] = related;
}

template<class Before>
void order(double* out, unsigned n, Before before) {
  for (unsigned i = 0; i < n; ++i) {
    unsigned j = i;
    while (j && before(i, unsigned(out[j - 1]))) {
      out[j] = out[j - 1];
      --j;
    }
    out[j] = i;
  }
}
} // namespace

extern "C" HEX_WASM_EXPORT("hex_auto_control")
HexStatus hex_auto_control(double* s, uint32_t bytes, uint32_t cmd, uint32_t n) {
  if (!valid(s, bytes)) return HEX_ERR_INVALID_ARG;
  const unsigned slots = bytes / 8 - kHeader;
  double* data = s + kHeader;
  if (cmd == VerifyBudget) {
    // One verification request. A fractional final unit is usable, but the
    // debit must not consume units reserved for the next mode or goal.
    if (n != 1 || slots != 4 || !(data[1] == 0 || data[1] == 1))
      return HEX_ERR_INVALID_ARG;
    const double cap = data[3] >= 0 && data[3] <= 9007199254740991. &&
                       __builtin_floor(data[3]) == data[3] ? data[3] : 48;
    const bool allowed = data[0] > 0 && data[2] < cap;
    if (allowed && data[1]) data[0] = sub(data[0], 1);
    data[1] = allowed;
    return HEX_OK;
  }
  if (cmd == Targets) {
    if (n > 12 * kGoals + 64 || slots != 3 * n + 1) return HEX_ERR_INVALID_ARG;
    double* selected = data + 2 * n;
    unsigned count = 0;
    // Each pair is an address identity and its position in the semantic
    // candidate list. Notables carry position zero. Zero identity is absent.
    for (unsigned i = 0; i < n && s[Enabled] && count < s[DeepLimit]; ++i) {
      // C9-008 (tests/wasm-auto-control.test.mjs). A NaN identity or
      // position must not consume a slot reserved for the top two rows.
      const double id = data[2*i], position = data[2*i+1];
      if (!__builtin_isfinite(id) || id <= 0 || (position != 0 && position != 1)) continue;
      bool duplicate = false;
      for (unsigned j = 0; j < count; ++j) {
        if (data[2*unsigned(selected[j])] == id) { duplicate = true; break; }
      }
      if (!duplicate) selected[count++] = i;
    }
    selected[n] = count;
    return HEX_OK;
  }
  if (cmd == DeepOrder && n <= 2 * kGoals + 64 && slots == 3*n) {
    order(data + 2*n, n, [data](unsigned i, unsigned j) {
      return data[2*i] != data[2*j] ? data[2*i] > data[2*j] : data[2*i+1] > data[2*j+1];
    });
    return HEX_OK;
  }
  if (n > kGoals) return HEX_ERR_INVALID_ARG;
  if (cmd == Init && !slots) {
    // REG-AUTO-GOAL-COVERAGE: per-goal overrides never lift the total.
    s[Remaining] = s[Total] = budget(s[Total], 24 * n);
    s[PerGoal] = budget(s[PerGoal], 24);
    s[Field] = budget(s[Field], 7);
    s[Location] = budget(s[Location], 7);
    s[Function] = budget(s[Function], 12);
    const double d = budget(s[DeepLimit], 12);
    s[DeepLimit] = d <= 9007199254740991. && __builtin_floor(d) == d ? d : 12;
  } else if (cmd == Order && slots >= 3*n && (n ? (slots - 3*n) % (2*n) == 0 : !slots)) {
    // REG-STATE-KEY-PRIORITY (tests/state-key-rank.test.mjs). Goals spend one
    // shared verification allowance in this order. Goal A scores 25+56, B 50,
    // and the 56 come from a state key: B still goes first, because static
    // key evidence needs no verification and must not take B's checks away.
    const unsigned width = n ? (slots - 3*n) / (2*n) : 0;
    for (unsigned i = 0; i < n && width; ++i) {
      double top = 0;
      const double* rows = data + 3*n + 2*width*i;
      for (unsigned j = 0; j < width; ++j) {
        const double own = rows[2*j] - rows[2*j+1];
        if (own > top) top = own;
      }
      data[2*i] = top;
    }
    order(data + 2*n, n, [data](unsigned i, unsigned j) { return data[2*i] > data[2*j]; });
    s[Next] = s[Enabled] || s[Classes];
    for (unsigned i = 0; i < n; ++i) data[2*i+1] = data[2*i+1] > 0;
  } else if (cmd == Step && !slots && n <= FunctionMode) {
    step(s, n);
  } else if (cmd == Finalize && slots == (kPinSize+2)*n) {
    s[Used] = s[Total] - s[Remaining];
    for (unsigned i = 0; i < n; ++i) {
      const Pin pin{data + kPinSize*i};
      data[kPinSize*n+i] = (pin.p[0] == 3 ? 1 : 0) | (pin.multiple() ? 2 : 0) | (pin.settled() ? 4 : 0);
    }
    order(data + (kPinSize+1)*n, n, [data](unsigned i, unsigned j) {
      const double *a = data + kPinSize*i, *b = data + kPinSize*j;
      return a[0] != b[0] ? a[0] > b[0] : strength(a) > strength(b);
    });
  } else return HEX_ERR_INVALID_ARG;
  return HEX_OK;
}

namespace {
bool section_has(const uint16_t* text,unsigned n,const char* needle) {
  for (unsigned i=0;i<n;++i) {
    unsigned j=0;
    while (needle[j] && i+j<n) {
      unsigned c = text[i+j];
      if (c >= 'A' && c <= 'Z') c += 32;
      if (c != unsigned(needle[j])) break;
      ++j;
    }
    if (!needle[j]) return true;
  }
  return false;
}
} // namespace

// A stable four-bucket pass preserves file order among regions with
// the same priority. The host only performs the selected file reads.
extern "C" HEX_WASM_EXPORT("hex_auto_regions")
int32_t hex_auto_regions(uint32_t* rows,uint32_t bytes,uint32_t n) {
  if (n > 32768 || bytes < n*16 || !valid(rows,bytes,8)) return -1;
  const auto* text = reinterpret_cast<const uint16_t*>(rows + 4*n);
  unsigned left = (bytes-16*n)/2, count = 0;
  for (unsigned i=0;i<n;++i) {
    const unsigned k=rows[4*i], f=rows[4*i+1];
    if (k > left) return -1;
    rows[4*i+2] = !(f&1) ? 4 :
      section_has(text,k,"const") || section_has(text,k,"rodata") || section_has(text,k,"rdata") ? 0 :
      !(f&2) && section_has(text,k,"data") ? 1 : (f&2) || section_has(text,k,"text") ? 2 : 3;
    left -= k; text += k;
  }
  for (unsigned priority=0;priority<4;++priority)
    for (unsigned i=0;i<n;++i) if (rows[4*i+2]==priority) rows[4*(count++)+3]=i;
  return count;
}

extern "C" HEX_WASM_EXPORT("hex_auto_file_kind")
uint32_t hex_auto_file_kind(uint32_t prefix,uint32_t tail,uint32_t bytes) {
  if (bytes<4) return 0;
  if ((prefix & 0xffffffu) == 0x088b1fu) return 1;
  if (prefix == 0xfd2fb528u) return 2;
  if (prefix == 0x184d2204u) return 3;
  if (prefix == 0x04034b50u) return 4;
  if (bytes>=6 && prefix == 0x587a37fdu && tail == 0x5a) return 5;
  switch (prefix & 0xffffu) {
    case 0x0178: case 0x5e78: case 0x9c78: case 0xda78: return 6;
    default: return 0;
  }
}

// Per category retain two new addresses in scan order. A source at an
// existing anchor contributes another reason without consuming a new slot.
extern "C" HEX_WASM_EXPORT("hex_auto_numeric_leads")
int32_t hex_auto_numeric_leads(uint64_t* rows, uint32_t bytes, uint32_t anchors) {
  if (!valid(rows, bytes, 16) || bytes % 16 || anchors > bytes/16) return -1;
  uint64_t kept[4]{};
  unsigned count = 0;
  for (unsigned group = 0; group < 2; ++group) {
    unsigned seen = 0, added = 0;
    const unsigned end = group ? bytes/16 : anchors;
    for (unsigned i = group ? anchors : 0; i < end; ++i) {
      uint64_t* row = rows + 2*i;
      row[1] = 0;
      unsigned j = 0;
      while (j < count && kept[j] != row[0]) ++j;
      // REG-NUMERIC-LEAD-ANCHOR: anchors A,B and sources C,D,A: A is kept, so
      // its source reason stays although C and D used both new slots.
      if (j == count && added == 2) continue;
      if (seen & (1u << j)) continue;
      seen |= 1u << j;
      if (j == count) { kept[count++] = row[0]; ++added; }
      row[1] = j + 1;
    }
  }
  return 0;
}

// External API edges. A page first requests caller lookups for eligible
// targets. Page-local function handles index caller-owned 16-name snapshots.
extern "C" HEX_WASM_EXPORT("hex_auto_api_edges")
int32_t hex_auto_api_edges(uint32_t* words, uint32_t bytes, uint32_t n, uint32_t groups, uint32_t pass) {
  if (!valid(words,bytes,8) || n>8192 || groups>n || bytes!=4*(2*n+16*groups)) return -1;
  if (pass>1 || (!pass && groups)) return -1;
  for (unsigned i=0; i<n; ++i) {
    uint32_t &tag=words[2*i], name=words[2*i+1];
    if (!pass) {
      // 1=stub, 2=pointer. Bit 16 marks name-only providers, bit 0 then indicates a local definition.
      tag = name && (tag==1 || tag==2 || tag==65536);
      continue;
    }
    if (!tag || !name) continue;
    if (tag>groups) return -1;
    auto* names=words+2*n+16*(tag-1);
    tag=0;
    for (unsigned j=0; j<16; ++j) {
      if (names[j]==name) break;
      if (!names[j]) { names[j]=name; tag=1; break; }
    }
  }
  return 0;
}
