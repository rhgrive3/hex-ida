#pragma once

#include "analysis/auto_summary_text.hpp"

namespace hex::summary {

inline bool map_plan(uint32_t* buf, unsigned words, unsigned n, unsigned flags) {
  if (words < 4002) return false;
  buf[0] = flags & 1 ? 2 : flags & 2 ? 1 : 0;
  buf[1] = n > 4000 ? 4000 : n;
  for (unsigned i = 0; i < buf[1]; ++i) {
    buf[i + 2] = n <= 4000 || i < 2000 ? i :
        2000 + (uint64_t(2 * (i - 2000) + 1) * (n - 2000)) / 4000;
  }
  return true;
}

struct MapRow { uint32_t mask, text, n, handles[8]; };
struct MapUser { uint32_t id, n, samples[3]; };
struct MapGroup { uint32_t id, score, methods, n; MapUser users[60]; };
constexpr unsigned result_size = 20 + 18 * 304;
static_assert(sizeof(MapGroup) == 304 * 4);

inline bool string_map(uint32_t* buf, unsigned size, unsigned count, unsigned handles) {
  if (count > 20000 || handles > 40000 ||
      size < result_size + count * 11 + (handles + 1) * 6) return false;
  const auto* rows = reinterpret_cast<const MapRow*>(buf + result_size);
  auto* groups = reinterpret_cast<MapGroup*>(buf + 20);
  auto* order = buf + 1;
  auto* positions = buf + result_size + count * 11;
  auto* users = reinterpret_cast<MapUser*>(positions + handles + 1);
  unsigned n = 0, inserted = 0;
  for (unsigned i = 0; i < count; ++i) {
    const auto& r = rows[i];
    if (!r.n) continue;
    if (r.n > 8) return false;
    // #5109: continuation rows carry remaining host references for
    // this string. Its category points were credited on the first row.
    if (r.mask & 0x80000000u) continue;
    if (r.mask >= (1u << 18)) return false;
    for (unsigned bits = r.mask; bits; bits &= bits - 1) {
      unsigned f = __builtin_ctz(bits);
      if (!(inserted & (1u << f))) {
        order[n++] = f;
        inserted |= 1u << f;
        groups[f].id = f;
        groups[f].score = groups[f].methods = groups[f].n = 0;
      }
      groups[f].score += weak(f) ? 1 : 2;
    }
  }
  buf[0] = n;
  // One feature at a time bounds the scratch requirement even for 4000
  // rows with eight distinct callers and all eighteen feature bits set.
  for (unsigned g = 0; g < n; ++g) {
    auto& group = groups[order[g]];
    for (unsigned i = 0; i <= handles; ++i) positions[i] = 0;
    for (unsigned i = 0; i < count; ++i) {
      const auto& r = rows[i];
      if (!(r.mask & (1u << group.id))) continue;
      for (unsigned j = 0; j < r.n; ++j) {
        auto id = r.handles[j];
        if (!id) continue;
        if (id > handles) return false;
        if (!positions[id]) {
          users[group.methods] = {id,0,{}};
          positions[id] = ++group.methods;
        }
        auto& u = users[positions[id] - 1];
        unsigned k = 0;
        while (k < u.n && u.samples[k] != r.text) ++k;
        if (k == u.n && k < 3) u.samples[u.n++] = r.text;
      }
    }
    for (unsigned hits = 3; hits; --hits) {
      for (unsigned i = 0; i < group.methods && group.n < 60; ++i) {
        if (users[i].n == hits) group.users[group.n++] = users[i];
      }
    }
    const unsigned f = group.id;
    unsigned at = g;
    while (at) {
      const auto& prev = groups[order[at - 1]];
      if (prev.methods + prev.score >= group.methods + group.score) break;
      order[at] = order[at - 1]; --at;
    }
    order[at] = f;
  }
  return true;
}

// Buffer holds one class per row. Name, string, API and vendor information
// are independent input sources. Detail handles point into host-owned arrays.
struct Pair { uint32_t code, detail; };
struct Vote {
  uint32_t points, first, n;
  Pair reasons[6];
};

struct ClassRow {
  uint32_t instances, statics, features, hints, vendor;
  uint32_t call_queries, methods, method, request, strings, apis, category, score, why;
  uint32_t calls[20];
  Pair answers[36];  // first 24 string masks, then 12 API category ordinals
  Vote votes[19];
  uint32_t seen, taken, total_calls;

  void add(unsigned id, unsigned points, unsigned source, unsigned detail = 0) {
    auto& v = votes[id];
    if (!v.points) v.first = ++seen;
    v.points += points;
    if (v.n < 6) v.reasons[v.n++] = {source * 256 + points,detail};
  }
  void add_features(uint32_t mask, unsigned code, unsigned detail) {
    for (unsigned bits = mask & 0x3ffff; bits; bits &= bits - 1) {
      const auto f = __builtin_ctz(bits);
      add(f,weak(f) ? 1 : 2,code,detail);
      if (code == 2) ++strings;
    }
  }
  void init() {
    seen = taken = strings = apis = total_calls = 0;
    methods = instances + statics;
    call_queries = methods < 20 ? methods : 20;
    for (auto& v : votes) v = {};
    if ((vendor & 7) == 1) {
      add(vendor & 8 ? 12 : 18,6,0);
      taken = 60;
      return;
    }
    constexpr unsigned categories[] = {4,5,6,2,1,0,0,10,3,7,8,9,12,11,14,15,17,16,13,18};
    for (unsigned i = 0; i < 20; ++i) {
      if (hints & (1u << i)) add(categories[i],i == 6 || i == 19 ? 1 : i >= 16 ? 2 : 3,1);
    }
    add_features(features,1,0);
  }
  void receive() {
    // #5208: only a bounded function range may contribute method evidence.
    // The host returns an empty answer for absent or unbounded ranges.
    if (request & 1) {
      for (unsigned i = 0; i < 24 && strings < 24; ++i)
        add_features(answers[i].code,2,answers[i].detail);
    }
    if (request & 2) {
      // network,httpapi,crypto,secret,keychain,antidebug,storage,io,
      // database,prefs,ui,log,error in the host knowledge table.
      constexpr unsigned categories[] = {10,10,11,11,11,11,3,3,3,3,13,16,16};
      for (unsigned i = 24; i < 36 && apis < 16; ++i) {
        if (answers[i].code && answers[i].code <= 13) {
          add(categories[answers[i].code - 1],2,3,answers[i].detail);
          ++apis;
        }
      }
    }
  }
  void next(unsigned hosts) {
    request = 0;
    if (taken >= methods || taken >= 60) return;
    if (strings < 24) request |= hosts & 1;
    if (apis < 16) request |= hosts & 2;
    const unsigned pairs = instances < statics ? instances : statics;
    const unsigned i = taken++;
    // REG-SUMMARY-CLASS: interleave instance and class methods before
    // the 60-item cap, even if the first array alone would exhaust it.
    if (i < 2 * pairs) method = i / 2 + ((i & 1) ? instances : 0);
    else method = instances > statics ? i - pairs : i;
  }
  void finish() {
    unsigned specific = 19, generic = 19;
    total_calls = 0;
    for (unsigned i = 0; i < call_queries; ++i) total_calls += calls[i];
    for (unsigned id = 0; id < 19; ++id) {
      auto& v = votes[id];
      if (!v.points) continue;
      auto& best = id == 13 || id == 18 ? generic : specific;
      if (best == 19 || votes[best].points < v.points ||
          (votes[best].points == v.points && votes[best].first > v.first)) best = id;
    }
    category = specific != 19 && (generic == 19 || votes[specific].points >= 3 ||
               votes[specific].points >= votes[generic].points) ? specific : generic;
    score = why = 0;
    if (category != 19) { score = votes[category].points; why = votes[category].n; }
  }
};
static_assert(sizeof(ClassRow) == 394 * 4);

// REG-MAP-STREAM (tests/wasm-auto-summary.test.mjs). Some classes need
// 60 method requests, others finish on the name alone. Keep the original
// interleaving and stop signals without copying all 19 vote histories on
// every request. No persistent engine state survives a provider callback.
inline bool classify_stream(uint32_t* p,unsigned words,unsigned n,unsigned hosts,unsigned mode) {
  if (!n || n>256 || hosts>3 || mode>2) return false;
  if (mode==2) {
    if (words!=20*n) return false;
    for (unsigned i=0;i<n;++i) {
      unsigned sum=0;
      for (unsigned j=0;j<20;++j) sum+=p[20*i+j];
      p[i]=sum;
    }
    return true;
  }
  // Output: [active, finished, stateEnd], active descriptors, packed
  // nonempty votes, finished summaries. Input follows this bounded span.
  constexpr unsigned history=9+19*15, summary=18;
  const unsigned reserved=3+n*(history+3);
  if (words<reserved+(mode ? 72u : 5u)*n) return false;
  const uint32_t* const input=p+reserved;
  const uint32_t* const end=p+words;
  const uint32_t* state=input+72*(mode ? n : 0);
  if (mode) {
    if (end-state<3 || state[0]!=n || state[2]!=unsigned(end-state) ||
        end-state<3+3*n) return false;
    state+=3+3*n;
  } else if (words!=reserved+5*n) return false;
  uint32_t* out=p+3+3*n;
  uint32_t* results=p+reserved;
  unsigned active=0,done=0;
  for (unsigned i=0;i<n;++i) {
    ClassRow row{};
    unsigned id=i;
    if (!mode) {
      const auto* r=input+5*i;
      row.instances=r[0]; row.statics=r[1]; row.features=r[2];
      row.hints=r[3]; row.vendor=r[4];
      row.init();
    } else {
      const auto* descriptor=input+72*n+3+3*i;
      id=descriptor[0];
      row.request=descriptor[1];
      if (id>=256 || !row.request || row.request>3 || end-state<9) return false;
      row.instances=state[0]; row.statics=state[1]; row.methods=state[2];
      row.call_queries=state[3]; row.strings=state[4]; row.apis=state[5];
      row.seen=state[6]; row.taken=state[7];
      const unsigned bits=state[8];
      if (bits>>19 || row.call_queries>20 || row.taken>60) return false;
      state+=9;
      for (unsigned j=0;j<19;++j) if (bits&(1u<<j)) {
        if (end-state<3 || state[2]>6 || end-state<3+2*state[2]) return false;
        auto& v=row.votes[j];
        v.points=state[0]; v.first=state[1]; v.n=state[2]; state+=3;
        for (unsigned k=0;k<v.n;++k,state+=2) v.reasons[k]={state[0],state[1]};
      }
      const auto* a=input+72*i;
      for (auto& answer:row.answers) { answer={a[0],a[1]}; a+=2; }
      row.receive();
    }
    row.next(hosts);
    if (!row.request) {
      row.finish();
      results-=summary;
      results[0]=id; results[1]=row.methods; results[2]=row.call_queries;
      results[3]=row.category; results[4]=row.score; results[5]=row.why;
      for (unsigned j=0;j<6;++j) {
        const Pair reason=j<row.why ? row.votes[row.category].reasons[j] : Pair{};
        results[6+2*j]=reason.code; results[7+2*j]=reason.detail;
      }
      ++done;
      continue;
    }
    auto* descriptor=p+3+3*active++;
    descriptor[0]=id; descriptor[1]=row.request; descriptor[2]=row.method;
    out[0]=row.instances; out[1]=row.statics; out[2]=row.methods;
    out[3]=row.call_queries; out[4]=row.strings; out[5]=row.apis;
    out[6]=row.seen; out[7]=row.taken;
    auto* mask=out+8;
    *mask=0; out+=9;
    for (unsigned j=0;j<19;++j) {
      const auto& v=row.votes[j];
      if (!v.points) continue;
      *mask|=1u<<j;
      *out++=v.points; *out++=v.first; *out++=v.n;
      for (unsigned k=0;k<v.n;++k) {
        *out++=v.reasons[k].code; *out++=v.reasons[k].detail;
      }
    }
  }
  if (mode && state!=end) return false;
  // Every finished row releases its entire history slot. Compact only
  // after all the variable-width state records have been consumed.
  auto* cursor=p+3+3*active;
  for (auto* r=p+3+3*n;r<out;++r) *cursor++=*r;
  p[0]=active; p[1]=done; p[2]=unsigned(cursor-p);
  for (auto* r=results;r<input;++r) *cursor++=*r;
  return true;
}

inline bool classify(uint32_t* buf, unsigned size, unsigned count, unsigned hosts, unsigned mode) {
  if (size < 1 || count > (size - 1) / 394 || mode > 2) return false;
  auto* rows = reinterpret_cast<ClassRow*>(buf + 1);
  buf[0] = 0;
  for (unsigned i = 0; i < count; ++i) {
    auto& r = rows[i];
    if (!mode) r.init();
    else if (mode == 2) {
      if (r.call_queries > 20) return false;
      r.finish();
      continue;
    } else {
      if (!r.request) continue;
      r.receive();
    }
    r.next(hosts);
    buf[0] |= r.request;
  }
  return true;
}

struct Group {
  double methods, fields, calls, score;
  uint32_t count, first;
};
struct GroupState {
  uint32_t order[20], n, unknown;
  Group groups[20];
  uint32_t unknowns[200];
};
static_assert(sizeof(GroupState) == 422 * 4);
struct ClassFacts { uint32_t id, points, methods, fields, calls, index; };
struct SortRow { double key; uint32_t index, category; };
inline bool class_groups(uint32_t* buf, unsigned size, unsigned count) {
  if (size < 422 || count > (size - 422) / 14) return false;
  auto& state = *reinterpret_cast<GroupState*>(buf);
  auto* rows = reinterpret_cast<ClassFacts*>(buf + 422);
  auto* keys = reinterpret_cast<SortRow*>(rows + count);
  if (state.unknown > 200) return false;
  for (unsigned i = 0; i < count; ++i) {
    const auto& r = rows[i];
    if (r.id >= 20) return false;
    auto& g = state.groups[r.id];
    if (!g.count) g.first = r.index;
    g.methods += r.methods; g.fields += r.fields;
    g.calls += r.calls; g.score += r.points;
    ++g.count;
    if (r.id == 19 && state.unknown < 200) state.unknowns[state.unknown++] = r.index;
    keys[i] = {double(r.calls) + r.methods,r.index,r.id};
    keys[count + i] = {r.points + r.calls / 4.0 + r.methods / 8.0,r.index,r.id};
  }
  state.n = 0;
  for (unsigned i = 0; i < 19; ++i) {
    const auto& g = state.groups[i];
    if (!g.count) continue;
    unsigned pos = state.n++;
    while (pos) {
      const auto& p = state.groups[state.order[pos - 1]];
      const double score = g.score + g.calls / 2, previous = p.score + p.calls / 2;
      if (previous > score || (previous == score && p.first <= g.first)) break;
      state.order[pos] = state.order[pos - 1]; --pos;
    }
    state.order[pos] = i;
  }
  return true;
}

// External merge windows allow class tables larger than one scratch block.
// When either input window empties, the host refills it before continuing.
inline bool order_classes(uint32_t* buf, unsigned size, unsigned n, unsigned split, unsigned mode) {
  if (size < 2 || n > (size - 2) / 8 || split > n) return false;
  auto* rows = reinterpret_cast<SortRow*>(buf + 2);
  auto* result = rows + n;
  if (mode) {
    unsigned i = 0, j = split;
    while (i < split && j < n) {
      const unsigned k = i + j - split;
      result[k] = rows[i].key >= rows[j].key ? rows[i++] : rows[j++];
    }
    buf[0] = i; buf[1] = j - split;
    return true;
  }
  for (unsigned width = 1; width < n; width *= 2) {
    for (unsigned offset = 0; offset < n; offset += 2 * width) {
      unsigned i = offset, mid = offset + width < n ? offset + width : n;
      unsigned j = mid, end = offset + 2 * width < n ? offset + 2 * width : n;
      for (unsigned k = offset; k < end; ++k)
        result[k] = j == end || (i < mid && rows[i].key >= rows[j].key) ? rows[i++] : rows[j++];
    }
    for (unsigned k = 0; k < n; ++k) rows[k] = result[k];
  }
  return true;
}

}  // namespace hex::summary
