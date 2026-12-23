#include "auto_rank_words.hpp"
#include "auto_math.hpp"

#if defined(HEX_UNIFIED_WASM)
namespace hex::runtime { Arena* shared_scratch_arena(); }
#endif

namespace {
using namespace hex::preset;

// Wire ordinals correspond to ACTION in role.js. Unknown operations
// neither imply arithmetic nor discard a known earlier primary step.
enum Action : U {
  Increase, Decrease, Scale, Shrink, Set, Get, Clear, Flag, Swap, Check,
  Save, Load, Send, Show, Make, Dispatch, Compute, Unknown
};
enum Kind : U { Other, Read, Write, Rmw };
enum Subject : U { Nothing, Field, Local, Location, Computed };
enum Detail : U {
  ChainVerified, FormulaVerified, StepLabelled, VerbRmw, VerbImm, VerbSelector,
  AccessorMetadata, VerbAccessor, AccessorMatch, VerbShape, VerbNone, VerbApi,
  SubjectField, Numeric, Conflict, TopicConflict, Unnamed, TopicName, TopicSelector,
  TopicString, TopicClass, TopicCallee, TopicCaller, Agree, Rival
};
struct Slice { U start, length; };
struct Update { U kind, flags, owner, object; Slice field; };
struct Api { U id, cat, io; };

struct Plan {
  Slice name, selector, property;
  U owner, metadata, verified, comparisons, calls, conditionals, stores, storage, actions, reserved;
  U change[4], n, exact, synthetic, property_start, accessor, action, api, auto_name, space;
  U selectors, strings, callees;
};
static_assert(sizeof(Plan) == 32*4);

bool automatic_name(Text t) {
  if (t.n <= 4 || fold(t[0]) != 's' || fold(t[1]) != 'u' || fold(t[2]) != 'b' || t[3] != '_') return false;
  for (U i = 4; i < t.n; ++i) if (!digit(t[i]) && (fold(t[i]) < 'a' || fold(t[i]) > 'f')) return false;
  return true;
}

Text accessor_name(Text sel, U& kind) {
  auto colon = find(sel,lit(u":"));
  Text key{};
  if (colon == none) { key = strip(sel); kind = Read; }
  else if (at(sel,0,lit(u"set")) && colon == sel.n-1) {
    key = strip(sel.slice(3,colon)); kind = Write;
  }
  if (!key.n) kind = 0;
  return key;
}

bool same_name(Text a, Text b) {
  U i = 0, j = 0;
  while (i < a.n && j < b.n) {
    const U x = unicode::scalar(a,i), y = unicode::scalar(b,j);
    if (unicode::lowercase(x) != unicode::lowercase(y)) return false;
    i += x > 65535 ? 2 : 1;
    j += y > 65535 ? 2 : 1;
    if (x == 0x130 && y != x && b[j++] != 0x307) return false;
    if (y == 0x130 && x != y && a[i++] != 0x307) return false;
  }
  return i == a.n && j == b.n;
}

bool plan(uint32_t* ptr, U words, U n, U apis) {
  if (words < 32 || n > (words - 32) / 6 || apis > (words - 32 - n * 6) / 3) return false;
  auto& p = *reinterpret_cast<Plan*>(ptr);
  const auto* updates = reinterpret_cast<const Update*>(ptr + 32);
  const auto* api = reinterpret_cast<const Api*>(updates + n);
  const Text data{reinterpret_cast<const C*>(api + apis),2 * (words - 32 - n * 6 - apis * 3)};
  bool valid = true;
  const auto read = [&](Slice s) {
    if (s.start > data.n || s.length > data.n - s.start) { valid = false; return Text{}; }
    return data.slice(s.start,s.start + s.length);
  };
  p.auto_name = automatic_name(read(p.name));
  auto key = accessor_name(read(p.selector),p.accessor);
  const auto property = read(p.property);
  p.property_start = property.n - strip(property).n;
  p.n = p.exact = p.synthetic = 0;
  bool write = false;
  // REG-AUTO-ACCESSOR: a verified setter may be the fifth update after
  // four incidental writes. Find it before imposing the four-seat cap.
  for (U i = 0; i < n; ++i) {
    const auto& u = updates[i];
    if (u.kind != Read && (u.flags & 2)) write = true;
    if (!p.exact && p.accessor && u.kind == p.accessor && (u.flags & 1) &&
        (!p.owner || !u.owner || p.owner == u.owner) && same_name(key,strip(read(u.field)))) {
      p.exact = i + 1;
      p.change[p.n++] = i + 1;
    }
  }
  if (!p.exact && p.accessor && p.metadata) {
    p.synthetic = p.accessor;
    p.change[p.n++] = 0;
  }
  for (U i = 0; i < n && p.n < 4; ++i) {
    if (!p.exact || updates[i].object != updates[p.exact - 1].object) p.change[p.n++] = i + 1;
  }

  p.action = Unknown;
  p.api = 0;
  constexpr U api_actions[] = {Unknown,Save,Save,Send,Show,Save,Check,Check};
  for (U i = 0; i < apis; ++i) {
    const auto& a = api[i];
    if (a.id == 1) p.action = Make;
    else if (a.id >= 2 && a.id <= 5) {
      // REG-AUTO-STORAGE: two prologue stores do not turn a pure read into a save.
      const auto hints = a.io | p.storage;
      p.action = hints & 1 ? Save : hints & 2 ? Load : write || p.stores > 2 ? Save : Load;
    } else if (a.cat < 8) p.action = api_actions[a.cat];
    if (p.action != Unknown) { p.api = i + 1; break; }
  }
  if (!p.api) {
    if (p.comparisons && p.conditionals) p.action = Check;
    else if (p.calls >= 3) p.action = Dispatch;
  }
  p.space = (n < 4 ? n + 2 : 6) * p.actions;
  if (p.space < 12) p.space = 12;
  p.selectors = 12; p.strings = p.callees = 24;
  return valid;
}

struct Source { U code, reserved; };
struct Match { double field, text; };
struct Topic {
  double strength[6], total;
  U detail[6], order[6], n, id;
  void observe(U i, U key, const Match& m) {
    bool field = key != 2 && m.field > 0;
    const double scale = key == 6 ? 0.8 : key == 4 || key == 5 ? 0.9 : 1;
    double score = (field ? m.field : m.text) * scale;
    if (score > 1) score = 1;
    if (key == 6) key = 1;
    if (!(score > 0.05) || strength[key] >= score) return;
    if (!strength[key]) order[n++] = key;
    strength[key] = score;
    detail[key] = i * 2 + field;
  }
  void sum() {
    for (U i = 0; i < n; ++i) total += strength[order[i]];
  }
};

struct Seat { U kind, flags, type, start, count; };
enum SeatFlag : U {
  HasField = 1, Stack = 2, Named = 4, Exact = 8, Metadata = 16,
  Bool = 32, Byte = 64, ClassString = 128
};
struct Step { U op, flags, immediate; };
enum StepFlag : U { ClampPart = 1, Clamp = 2, Right = 4, HasValue = 8, Zero = 16 };
struct Verb {
  U action, index, amount;
  uint64_t factor;
};
Verb verb(const Seat& s, const Step* steps) {
  if (s.kind == Read) return {Get,0,0,0};
  if (s.kind == Write) return {Set,0,0,0};
  if (!s.count) return {Set,0,0,0};
  constexpr U actions[] = {
    Set,Increase,Increase,Increase,Decrease,Decrease,Decrease,Decrease,Scale,Scale,Scale,Scale,
    Shrink,Shrink,Shrink,Shrink,Shrink,Flag,Flag,Flag,Flag,Set,Set,Set,Set,Swap,Swap,Swap,Swap
  };
  U index = s.count - 1, best = 0;
  for (U i = 0; i < s.count; ++i) {
    const auto& step = steps[s.start + i];
    if (step.flags & ClampPart || !step.op || step.op >= 29) continue;
    const U rank = step.flags & Clamp ? 1 : step.op <= 16 ? 3 : step.op <= 20 ? 2 : 1;
    if (rank >= best) { best = rank; index = i; }
  }
  const auto& primary = steps[s.start + index];
  const U op = primary.op;
  if ((primary.flags & Right) && ((op >= 4 && op <= 6) || (op >= 11 && op <= 16))) {
    return {Set,index + 1,0,0};
  }
  U action = op < 29 ? actions[op] : Set;
  if (!(primary.flags & HasValue)) return {action,index + 1,0,0};
  if (op == 11 || op == 15 || op == 16) {
    if (primary.immediate > 53) return {action,index + 1,0,0};
    return {action,index + 1,2,uint64_t(1) << primary.immediate};
  }
  if (action == Set && (primary.flags & Zero)) action = Clear;
  return {action,index + 1,1,0};
}

struct Event { U code, detail; double strength, value; };
struct Candidate {
  U seat, subject, topic, action, index, amount;
  uint64_t factor;
  U n, reserved;
  Event events[20];
  void add(U code, double strength = 1, U detail = 0, double value = 0) {
    if (n < 20) events[n++] = {code,detail,strength,value};
  }
};

static_assert(sizeof(Candidate) == 130 * 4);
struct Build {
  U verified, updates, shape, api, chain_steps, distinct, labels, formula;
  double formula_strength;
  U n, reserved;
  Seat seats[4];
  Candidate output[24];
};
static_assert(sizeof(Build) == 3152 * 4);

U fit(const Seat& s, U want) {
  const auto t = s.type;
  if (want == 1) {
    if (t == 1 || t == 2) return (s.flags & (Byte|Bool)) == (Byte|Bool) ? Conflict : Numeric;
    if (t >= 3 && t <= 9) return Conflict;
  }
  if (want == 2) {
    if (t == 3 || (t == 1 && (s.flags & Byte))) return Numeric;
    if ((t >= 4 && t <= 9) || t == 2) return Conflict;
  }
  if (want == 3) {
    if (t == 5 || (t == 4 && (s.flags & ClassString))) return Numeric;
    if (t == 1 || t == 2) return Conflict;
  }
  return 0;
}

bool build(uint32_t* ptr, U size, U source_count, U goals, U steps) {
  if (size < 3152 || goals > 31 || source_count > 128 || steps > (size - 3152) / 3) return false;
  const U need = 3152 + goals * 2 + source_count * 2 + (source_count + 4) * goals * 4 + steps * 3;
  if (need > size) return false;
  auto& b = *reinterpret_cast<Build*>(ptr);
  if (b.updates > 4) return false;
  auto* wants = ptr + 3152;
  const auto* sources = reinterpret_cast<const Source*>(wants + goals * 2);
  const auto* matches = reinterpret_cast<const Match*>(sources + source_count);
  const auto* raw = reinterpret_cast<const Step*>(matches + (source_count + 4) * goals);
  Topic topics[31]{};
  U order[31], n = 0;
  for (U id = 0; id < goals; ++id) {
    auto& t = topics[id];
    t.id = id;
    for (U i = 0; i < source_count; ++i) {
      if (sources[i].code > 6) return false;
      t.observe(i,sources[i].code,matches[i * goals + id]);
    }
    if (!t.n) continue;
    t.sum();
    U pos = n++;
    while (pos && t.total > topics[order[pos - 1]].total) { order[pos] = order[pos - 1]; --pos; }
    order[pos] = id;
  }
  const U named = n < 3 ? n : 3;
  b.n = 0;
  for (U i = 0; i < b.updates + 2; ++i) {
    const bool chain = i == b.updates + 1, shape = i == b.updates;
    if (chain && b.chain_steps < 2) continue;
    if (shape && b.shape == Unknown && b.updates) continue;
    const Seat s = shape || chain ? Seat{} : b.seats[i];
    if (s.start > steps || s.count > steps - s.start) return false;
    const Verb v = chain ? Verb{Compute,0,0,0} : shape ? Verb{b.shape,0,0,0} : verb(s,raw);
    const U subject = chain ? Computed : shape ? Nothing : s.flags & HasField ? Field : s.flags & Stack ? Local : Location;
    for (U k = 0; k <= named; ++k) {
      const Topic* topic = k == named ? nullptr : &topics[order[k]];
      auto& c = b.output[b.n++];
      c.seat = chain ? 5 : shape ? 4 : i;
      c.subject = subject;
      c.topic = topic ? topic->id + 1 : 0;
      c.action = v.action; c.index = v.index; c.amount = v.amount; c.factor = v.factor;
      c.n = 0; c.reserved = chain && b.formula && b.distinct >= 2;
      if (chain) {
        c.add(ChainVerified,b.chain_steps >= 6 ? 1 : 0.4 + 0.1 * b.chain_steps);
        if (b.formula) c.add(FormulaVerified,b.formula_strength);
        if (b.labels >= 2) c.add(StepLabelled,b.labels >= 6 ? 1 : b.labels / 6.0);
      } else if (shape) {
        c.add(VerbNone);
        if (b.api) c.add(VerbApi);
        if (v.action == Check) c.add(VerbShape);
      } else {
        if (s.kind == Rmw && b.verified) c.add(VerbRmw);
        if (v.amount && b.verified) c.add(VerbImm);
        if (s.kind == Read || s.kind == Write) {
          if (s.flags & Metadata) { c.add(VerbSelector); c.add(AccessorMetadata); }
          else c.add(VerbAccessor);
          if ((s.flags & Exact) && b.verified) c.add(AccessorMatch);
        } else if (s.kind != Rmw) c.add(VerbShape,0.4);
      }
      if (subject == Field && (s.flags & Named)) {
        if (topic) {
          const auto& match = matches[(source_count + i) * goals + topic->id];
          if (match.field > 0) {
            c.add(SubjectField,match.field > 1 ? 1 : match.field);
            if (const U type = fit(s,wants[topic->id * 2])) c.add(type);
          } else c.add(TopicConflict,0.6);
        }
      } else if (subject == Location || subject == Field) c.add(Unnamed);
      if (topic) {
        for (U j = 0; j < 6; ++j) {
          if (topic->strength[j]) c.add(TopicName + j,topic->strength[j],topic->detail[j]);
        }
        if (topic->n >= 2) c.add(Agree,topic->n >= 3 ? 1 : 0.5,topic->n);
        if (n >= 2) {
          double other = topics[order[k == 0 ? 1 : 0]].total;
          c.add(Rival,other >= topic->total ? 1 : other / topic->total,0,other);
        }
      }
    }
  }
  return true;
}

struct Claim {
  double log_odds;
  U action, key, subject, topic, metadata, certain;
  bool same(const Claim& other) const {
    return action == other.action && subject == other.subject && key == other.key;
  }
};

struct Result {
  U verified, verdict, n, missing, settled, rival, alternative, other_count, up, down;
  U order[24], others[4];
};
static_assert(sizeof(Result) == 38*4);

// REG-AUTO-CLAIM: compare different (action, subject) claims when deciding
// the verdict. A tie on the topic alone must not unsettle the action.
bool claims(uint32_t* ptr, U size, U n) {
  if (!n || n > 24 || size < 38 + 8 * n) return false;
  auto& result = *reinterpret_cast<Result*>(ptr);
  const auto* rows = reinterpret_cast<const Claim*>(ptr + 38);
  result.n = result.missing = result.settled = result.rival = result.alternative = result.other_count = 0;
  // A runtime-declared accessor is the contract even if a lazy getter
  // also writes an internal cache.
  for (U i = 0; i < n; ++i) {
    if (rows[i].metadata) { result.order[result.n++] = i; break; }
  }
  for (U i = 0; i < n; ++i) {
    U j = 0;
    while (j < result.n && !rows[i].same(rows[result.order[j]])) ++j;
    if (j == result.n) result.order[result.n++] = i;
  }
  const auto best = result.order[0];
  const auto& top = rows[best];
  const bool unnamed = top.subject == Local || top.subject == Location;
  if ((unnamed || !result.verified) && result.verdict > 2) result.verdict = 2;
  if (unnamed) result.missing |= 1;
  if (top.subject == Computed && !top.certain) result.missing |= 2;
  if (!top.topic) result.missing |= 4;
  if (!result.verified) result.missing |= 8;
  const Claim* rival = nullptr;
  for (U i = 0; i < n; ++i) {
    if (i == best) continue;
    const auto& other = rows[i];
    if (result.other_count < 3) result.others[result.other_count++] = i;
    if (!result.alternative && (!other.same(top) || top.topic != other.topic)) result.alternative = i + 1;
    if (top.topic && top.same(other) && top.topic != other.topic) {
      if (!rival) rival = &other;
      if (!result.rival && other.topic) result.rival = other.topic;
    }
  }
  result.settled = top.topic && (!rival || top.log_odds - rival->log_odds >= hex::auto_math::log(4));
  if (result.settled) result.rival = 0;
  if (top.topic && !result.settled) result.missing |= 16;
  result.up = top.action == Increase || top.action == Scale;
  result.down = top.action == Decrease || top.action == Shrink;
  return true;
}

}  // namespace

extern "C" HEX_WASM_EXPORT("hex_auto_role")
int32_t hex_auto_role(uint32_t* ptr, uint32_t bytes, uint32_t op, uint32_t n, uint32_t m, uint32_t steps) {
  const auto addr = reinterpret_cast<uintptr_t>(ptr);
  if (!ptr || (addr & 7) || !bytes || (bytes & 3) || bytes > 1024 * 1024) return -1;
#if defined(HEX_UNIFIED_WASM)
  const auto* a = hex::runtime::shared_scratch_arena();
  const auto base = reinterpret_cast<uintptr_t>(a->base());
  if (addr < base || bytes > a->used() || addr - base > a->used() - bytes) return -1;
#elif defined(__wasm__)
  if (uint64_t(addr) + bytes > uint64_t(__builtin_wasm_memory_size(0)) * 65536u) return -1;
#endif
  const unsigned words = bytes / 4;
  if (op == 1) return plan(ptr,words,n,m) ? 0 : -1;
  if (op == 2) return build(ptr,words,n,m,steps) ? 0 : -1;
  if (op == 3) return claims(ptr,words,n) ? 0 : -1;
  return -1;
}
