#include "auto_math.hpp"
#if defined(HEX_UNIFIED_WASM)
namespace hex::runtime { Arena* shared_scratch_arena(); }
#endif

namespace {
using hex::auto_math::log;
using hex::auto_math::exp;
constexpr unsigned H = 52, W = 22;
enum Column { Code, Family, Group, Identifies, Verified, Source, Correlation, Lr,
              Strength, Cap, Raw, Applied, Factor, Nth, Kept, Order, MergeIndex,
              MergeCount, MergeSum, MergeFactor, MergeDetail, HasDetail };
constexpr unsigned metadata = 1, structural = 2, dataflow = 3;
bool valid(double* p, unsigned bytes) {
  const uintptr_t addr = reinterpret_cast<uintptr_t>(p);
  if (!addr || (addr & 7u) || (bytes & 7u) || bytes < H*8 || bytes > 8*1024*1024) return false;
#if defined(HEX_UNIFIED_WASM)
  const auto* a = hex::runtime::shared_scratch_arena();
  const uintptr_t base = reinterpret_cast<uintptr_t>(a->base());
  return addr >= base && bytes <= a->used() && addr - base <= a->used() - bytes;
#elif defined(__wasm__)
  return uint64_t(addr) + bytes <= uint64_t(__builtin_wasm_memory_size(0))*65536;
#else
  return true;
#endif
}
double min(double a, double b) { return a < b ? a : b; }
double max(double a, double b) { return a > b ? a : b; }
// C9-002 (tests/wasm-auto-fusion.test.mjs): NaN cannot be a probability.
double unit(double a) { return a >= 0 ? min(1, a) : 0; }
double count(double a, double fallback) { return __builtin_isfinite(a) && a >= 0 ? a : fallback; }
bool index_ok(double v, double bound) { return v >= 0 && v < bound && v == __builtin_floor(v); }

template<typename Before>
void stable_order(unsigned* order, unsigned n, Before before) {
  for (unsigned i = 1; i < n; ++i) {
    const unsigned id = order[i];
    unsigned j = i;
    while (j && before(id, order[j-1])) { order[j] = order[j-1]; --j; }
    order[j] = id;
  }
}

// C9-002 (tests/wasm-auto-fusion.test.mjs). Match validCalibrationPoints
// without sorting the shared curve. A NaN in either coordinate discards
// that pair. Stable ties use the last lower and first upper observation.
double calibrate(double score, const double* pts, unsigned n, bool& calibrated) {
  const double *lo = nullptr, *hi = nullptr;
  for (unsigned i = 0; i < n; ++i, pts += 2) {
    if (!__builtin_isfinite(pts[0]) || !__builtin_isfinite(pts[1])) continue;
    if (pts[0] < score) {
      if (!lo || pts[0] >= lo[0]) lo = pts;
    } else if (!hi || pts[0] < hi[0]) hi = pts;
  }
  calibrated = lo || hi;
  if (!lo) return hi ? unit(hi[1]) : score;
  if (!hi) return unit(lo[1]);
  const double t = (score - lo[0]) / max(1e-12, hi[0] - lo[0]);
  return unit(lo[1] + (hi[1] - lo[1]) * t);
}

// The compact lane interns source and correlation strings across the packet.
// A fresh bitset per candidate prevents evidence leaking between rivals.
constexpr unsigned PacketWords = 131072, MaxTokens = PacketWords / W;
struct Tokens {
  uint32_t bits[MaxTokens / 32 + 1]{};
  bool duplicate(unsigned id) {
    const uint32_t mask = 1u << (id % 32);
    uint32_t& word = bits[id / 32];
    const bool seen = word & mask;
    word |= mask;
    return seen;
  }
};
bool fuse(double* p, unsigned n, unsigned m, unsigned tokens,
          const double* curve = nullptr, bool rank_only = false) {
  const auto row = [p](unsigned i) { return p + H + W*i; };
  unsigned order[1024];
  const double prior = __builtin_isfinite(p[2]) ? max(1e-9, min(0.5, p[2]))
      : 1 / max(2, count(p[0], 200) + count(p[1], 40));
  double odds = log(prior / (1 - prior));
  for (unsigned i = 0; i < n; ++i) {
    double* r = row(i);
    // Output slots 10..14 initially carry authority metadata and the
    // three optional table/caller values. An adapter LR is never calibrated.
    if (!r[10] && r[11] && __builtin_isfinite(r[12])) r[Lr]=r[12];
    if (__builtin_isfinite(r[13]) && r[13]>1) r[Cap]=r[13];
    if (__builtin_isfinite(r[14]) && r[14]>1) r[Cap]=r[14];
    if (!index_ok(r[Family], 7) || !index_ok(r[Group], 8) ||
        !index_ok(r[Source], tokens+1) || !index_ok(r[Correlation], tokens+1) ||
        !index_ok(r[Code], 65536) || !__builtin_isfinite(r[Lr]) || r[Lr] <= 0 ||
        !__builtin_isfinite(r[Cap]) || r[Cap] <= 1) return false;
    r[Strength] = unit(count(r[Strength], 0));
    r[Raw] = log(max(1e-6, r[Lr])) * r[Strength];
    r[Kept] = r[Applied] = r[Nth] = 0;
    order[i] = i;
  }
  // A repeated source is consumed even when correlation subsequently
  // suppresses the item. Negative observations are never pooled.
  stable_order(order, n, [&](unsigned a, unsigned b) {
    const auto *x = row(a), *y = row(b);
    if (x[Raw] <= 0 || y[Raw] <= 0) return x[Raw] <= 0 && y[Raw] > 0;
    return x[Raw] != y[Raw] ? x[Raw] > y[Raw] : x[Code] < y[Code];
  });
  Tokens source, correlated;
  unsigned used = 0;
  for (unsigned i = 0; i < n; ++i) {
    const auto* r = row(order[i]);
    if (r[Raw] > 0) {
      const unsigned key = unsigned(r[Source]), group = unsigned(r[Correlation]);
      if (key && source.duplicate(key)) continue;
      if (group && correlated.duplicate(group)) continue;
    }
    order[used++] = order[i];
  }
  stable_order(order, used, [&](unsigned a, unsigned b) {
    const auto *x = row(a), *y = row(b);
    if (x[Identifies] != y[Identifies]) return x[Identifies] > y[Identifies];
    return __builtin_fabs(x[Raw]) > __builtin_fabs(y[Raw]);
  });
  double families[7]{}, groups[8]{}, net[8]{};
  double id = 0;
  unsigned nf = 0, ng = 0, pos = 0;
  bool seen_f[7]{}, seen_g[8]{}, positive[7]{};
  for (unsigned i = 16; i < H; ++i) p[i] = 0;
  unsigned verified = 0, detail = 0;
  for (unsigned i = 0; i < used; ++i) {
    auto* r = row(order[i]);
    const unsigned f = unsigned(r[Family]), g = unsigned(r[Group]);
    double delta = r[Raw];
    if (delta > 0) {
      unsigned nth = 0;
      for (unsigned j = 0; j < i; ++j) {
        const auto* prev = row(order[j]);
        if (prev[Raw] > 0 && prev[Code] == r[Code]) ++nth;
      }
      r[Nth] = nth;
      const double scale = r[Identifies] ? 1 : 0.2 + 0.8 * unit(id / log(10));
      delta *= (1 / (1 + nth * (f == 6 ? 0.45 : 1.2))) * scale;
      delta = min(delta, max(0, log(r[Cap]) - families[f]));
      if (g == metadata || g == dataflow)
        delta = min(delta, max(0, log(g == metadata ? 9600 : 6000) - groups[g]));
      families[f] += delta;
      groups[g] += delta;
      if (r[Identifies]) id += delta;
      if (r[Verified] && delta > 0) ++verified;
    }
    if (!seen_f[f]) { p[16+nf++] = f+1; seen_f[f] = true; }
    if (delta > 0 && !positive[f]) { p[30+pos++] = f+1; positive[f] = true; }
    if (g && delta && !seen_g[g]) { p[37+ng++] = g; seen_g[g] = true; }
    p[23+f] += delta;
    r[Kept] = i+1;
    r[Applied] = delta;
    if (!delta) continue;
    odds += delta;
    net[g] += delta;
    if (rank_only) continue;
    r[Factor] = exp(delta);
    row(detail++)[Order] = order[i];
  }
  p[0] = prior;
  p[1] = odds;
  p[2] = verified ? odds : min(odds, log(0.97/0.03));
  if (rank_only) return true;
  for (unsigned i = 0; i < detail; ++i) order[i] = unsigned(row(i)[Order]);
  stable_order(order, detail, [&](unsigned a, unsigned b) { return row(a)[Applied] > row(b)[Applied]; });
  unsigned merged[1024], codes = 0;
  for (unsigned i = 0; i < detail; ++i) {
    row(i)[Order] = order[i];
    auto* r = row(order[i]);
    unsigned j = 0;
    while (j < codes && row(merged[j])[Code] != r[Code]) ++j;
    if (j == codes) {
      merged[codes++] = order[i];
      r[MergeCount] = r[MergeSum] = 0;
      r[MergeDetail] = order[i];
    }
    auto* first = row(merged[j]);
    first[MergeSum] += r[Applied];
    ++first[MergeCount];
    if (!row(unsigned(first[MergeDetail]))[HasDetail]) first[MergeDetail] = order[i];
  }
  stable_order(merged, codes, [&](unsigned a, unsigned b) {
    return __builtin_fabs(row(a)[MergeSum]) > __builtin_fabs(row(b)[MergeSum]);
  });
  for (unsigned i = 0; i < codes; ++i) {
    row(i)[MergeIndex] = merged[i];
    auto* r = row(merged[i]);
    r[MergeFactor] = exp(r[MergeSum]);
  }
  p[3] = 1 / (1 + exp(-p[2]));
  bool calibrated;
  p[4] = calibrate(p[3], curve ? curve : row(n), m, calibrated);
  p[5] = verified;
  p[6] = id;
  p[7] = 0.2 + 0.8 * unit(id / log(10));
  p[8] = detail;
  p[9] = codes;
  unsigned mask = 0;
  for (unsigned g = 1; g < 8; ++g) if (net[g] > 0) mask |= 1u << g;
  p[10] = mask;
  // REG-AUTO-FUSION-BATCH. Keep the displayed number of independent
  // groups tied to precisely the same net-positive mask as the verdict.
  p[51] = 0x100 + __builtin_popcount(mask) + (calibrated ? 8 : 0);
  p[11] = __builtin_floor(p[2]*100 + 0.5)/100;
  p[12] = p[4] >= 0.85 ? 4 : p[4] >= 0.5 ? 3 : p[4] >= 0.15 ? 2 : 1;
  p[13] = min(3, p[12]);
  p[14] = p[4] >= 0.99 && verified;
  p[15] = 0;
  for (unsigned i = 0; i < detail; ++i) {
    const auto* r = row(order[i]);
    if (!r[Group]) p[15] = 1;
  }
  for (unsigned i = 1; i < 8; ++i) p[43+i] = net[i];
  return true;
}

// REG-AUTO-FUSION-BATCH (tests/wasm-auto-fusion.test.mjs). Each record is
// one independent scalar block. Read its shape before fuse overwrites the
// header. A second header claiming a row beyond the packet must fail before
// touching that row, even if the surrounding scratch allocation is larger.
bool fuse_batch(double* p, unsigned words, unsigned count) {
  if (!count || count > 256) return false;
  for (unsigned i = 0; i < count; ++i) {
    if (words < H || !index_ok(p[50],1025) || !index_ok(p[51],8193)) return false;
    const unsigned n = unsigned(p[50]), m = unsigned(p[51]);
    const unsigned length = H + W*n + 2*m;
    if (length > words || !fuse(p,n,m,n)) return false;
    words -= length;
    p += length;
  }
  return !words;
}

bool expand_item(const double* src, double* out) {
  if (!index_ok(src[3],32)) return false;
  const unsigned flags = unsigned(src[3]);
  out[Code] = src[0]; out[Family] = src[1]; out[Group] = src[2];
  out[Identifies] = flags & 1; out[Verified] = (flags >> 1) & 1;
  for (unsigned k = 4; k < 9; ++k) out[k+1] = src[k];
  out[10] = (flags >> 2) & 1; out[11] = (flags >> 3) & 1;
  out[12] = src[9]; out[13] = src[10]; out[14] = src[11];
  out[HasDetail] = flags >> 4;
  return true;
}

// REG-VERIFY-COMPACT (tests/wasm-auto-fusion.test.mjs). Compact inputs
// occupy the tail of the result arena. Validate the entire layout before
// expansion: an extra or truncated record would otherwise allow an earlier
// result to overwrite the next header. Each input ends no earlier than its
// expanded output, so forward reads/writes are safe even for the last row.
bool compact_fusion(double* p, unsigned words, unsigned count, unsigned input) {
  constexpr unsigned header = 5, item = 12;
  if (!count || count > 256 || words > PacketWords || input > words) return false;
  double* src = p + (words - input);
  unsigned consumed = 0, expanded = 0, tokens = 0;
  for (unsigned i = 0; i < count; ++i) {
    if (input - consumed < header || !index_ok(src[consumed],1025) ||
        !index_ok(src[consumed+1],8193)) return false;
    const unsigned n = unsigned(src[consumed]), m = unsigned(src[consumed+1]);
    consumed += header + n*item + 2*m;
    expanded += H + n*W + 2*m;
    tokens += n;
    if (consumed > input || expanded > words) return false;
  }
  if (consumed != input || expanded != words) return false;
  for (unsigned i = 0; i < count; ++i) {
    const unsigned n = unsigned(src[0]), m = unsigned(src[1]);
    p[0] = src[2]; p[1] = src[3]; p[2] = src[4];
    src += header;
    double* out = p + H;
    for (unsigned j = 0; j < n; ++j, src += item, out += W) {
      if (!expand_item(src,out)) return false;
    }
    for (unsigned j = 0; j < 2*m; ++j) *out++ = *src++;
    if (!fuse(p,n,m,tokens)) return false;
    p = out;
  }
  return true;
}

void decide(double* p) {
  // C9-001 (tests/wasm-auto-fusion.test.mjs). NaN bypasses both '<'
  // gates. Match verdictForFusions: invalid odds give no separation,
  // while a finite top without a runner-up still has infinite margin.
  const double margin = !__builtin_isfinite(p[0]) || (p[1] && !__builtin_isfinite(p[2]))
      ? -__builtin_inf() : p[1] ? p[0] - p[2] : __builtin_inf();
  const double prob = p[3] >= 0 && p[3] <= 1 ? p[3] : 0;
  const bool identifying = __builtin_isfinite(p[4]) && p[4] > 0;
  const bool verified = __builtin_isfinite(p[5]) && p[5] > 0;
  const unsigned mask = unsigned(p[6]), groups = __builtin_popcount(mask);
  const bool trusted = p[7] && mask == ((1u<<metadata) | (1u<<structural)) && !p[10];
  unsigned missing = (!identifying ? 1 : 0) | (!verified ? 2 : 0) | (groups < 3 ? 4 : 0)
    | (prob < 0.99 ? 8 : 0) | (margin < log(20) ? 16 : 0) | (p[8] ? 32 : 0);
  unsigned v = !missing ? 3
    : prob >= 0.85 && margin >= log(4) && (groups >= 3 || trusted) ? 2
    : prob >= 0.35 || (p[1] && margin < log(4) && prob >= 0.05) ? 1 : 0;
  if (!identifying && v > 1) v = 1;
  if (p[9] >= 0 && v) {
    if (p[9] < v) v = unsigned(p[9]);
    missing |= 64;
  }
  p[0] = v; p[1] = margin; p[2] = exp(margin); p[3] = groups; p[4] = missing;
}
// Variable-length UTF-16 keys are used only for tied C++ fields. The
// ordinary lane is stable even when two capped probabilities are equal.
bool rank(double* p, unsigned n, unsigned chars, bool field) {
  constexpr unsigned width = 9;
  const auto row = [p](unsigned i){ return p + H + width*i; };
  const double* keys = row(n);
  // The last slot in each row carries the heap permutation.
  for (unsigned i = 0; i < n; ++i) {
    row(i)[8] = i;
    const double* a = row(i);
    if (!index_ok(a[6], chars+1) || !index_ok(a[7], chars+1) || a[6]+a[7] > chars) return false;
  }
  // REG-LOCATION-OBJECT (tests/pinpoint-location-object.test.mjs): slot 0 of a
  // place marks an unidentified object. It counts as at most 0.35, so "+0x28"
  // of anything (0.996) does not hide "+0x30" of Fighter (0.994).
  const double unknown = log(0.35/0.65);
  const auto odds = [&](const double* a){ return a[0] && a[1]>unknown ? unknown : a[1]; };
  const auto before = [&](unsigned i, unsigned j) {
    const double *a = row(i), *b = row(j);
    if (field && a[0] != b[0]) return a[0] < b[0];
    if (!field && odds(a) != odds(b)) return odds(a) > odds(b);
    if (a[1] != b[1]) return a[1] > b[1];
    if (!field) return i < j;
    for (unsigned k = 2; k <= 4; ++k) if (a[k] != b[k]) return a[k] > b[k];
    if (a[5] != b[5]) return a[5] < b[5];
    if (!a[5]) return i < j;
    for (unsigned k = 0; k < a[7] && k < b[7]; ++k) {
      const double x = keys[unsigned(a[6])+k], y = keys[unsigned(b[6])+k];
      if (x != y) return x < y;
    }
    return a[7] != b[7] ? a[7] < b[7] : i < j;
  };
  // The final index tie-breaker makes the result stable. Large metadata
  // tables must be ordered before narrowing the field candidate set.
  auto sift = [&](unsigned at,unsigned size) {
    unsigned id = unsigned(row(at)[8]);
    while (at*2+1 < size) {
      unsigned child = at*2+1;
      if (child+1 < size && before(unsigned(row(child)[8]),unsigned(row(child+1)[8]))) ++child;
      if (!before(id,unsigned(row(child)[8]))) break;
      row(at)[8] = row(child)[8];
      at = child;
    }
    row(at)[8] = id;
  };
  for (unsigned i=n/2; i; --i) sift(i-1,n);
  for (unsigned i=n; i>1; --i) {
    const double tmp = row(0)[8]; row(0)[8] = row(i-1)[8]; row(i-1)[8] = tmp;
    sift(0,i-1);
  }
  return true;
}
// Rows carry field metadata and the native evidence totals. A recall-lane
// demotion must not hide the strongest rival when computing the margin.
enum FieldSlot { Exact, Recall, Literal, Anonymous, Odds, RawOdds, NameOdds, IsVerified,
                 Checked, UnknownOffset, Peripheral, Scale, VerifiedGain, FieldWidth };
// REG-FIELD-PACKED (wasm-auto-fusion.test.mjs). A checked candidate
// can still be a rival. Keep physical and logical offset flags separate.
constexpr unsigned PackedWidth=6;
template<bool packed> struct FieldLayout {
  static constexpr unsigned width=packed ? PackedWidth : unsigned(FieldWidth);
  static constexpr unsigned odds=packed ? 1 : unsigned(Odds);
  static constexpr unsigned scale=packed ? 4 : unsigned(Scale);
};
template<bool packed> bool field(double* p, unsigned n) {
  using Row=FieldLayout<packed>;
  const double* const first = p+H;
  unsigned best=n, rank=3, remaining=0, rival=0;
  bool name_rival=false, reachable=false;
  double best_upper=0;
  for (unsigned i=0;i<n;++i) {
    auto* r=p+H+i*Row::width;
    if (packed && !index_ok(r[0],64)) return false;
    const unsigned flags=packed ? unsigned(r[0]) : 0;
    const bool unknown=packed ? (flags&18)!=0 : r[UnknownOffset] || r[1];
    if (!packed) r[UnknownOffset]=unknown;
    if (i && (!rival || r[Row::odds]>first[rival*Row::width+Row::odds])) rival=i;
    if (packed ? (flags&5)!=0 : r[IsVerified] || r[0]) continue;
    const double cap=p[0]>1 && __builtin_isfinite(p[0]) ? p[0] : 4000;
    const double gain=r[Row::scale]*max(0,log(cap)-max(0,r[Row::scale+1]));
    const double upper=r[Row::odds]+gain+max(0,r[Row::odds+1]-log(0.97/0.03));
    const bool strong_name=first[Row::odds+2]>0 && r[Row::odds+2]+1e-9>=first[Row::odds+2];
    const bool threat=upper>first[Row::odds]-log(20);
    if (i && strong_name) name_rival=true;
    if (i && threat) reachable=true;
    if ((packed ? (flags&8)!=0 : bool(r[Checked])) || unknown || (i && !strong_name && !threat)) continue;
    const unsigned next_rank=!i ? 0 : strong_name ? 1 : 2;
    ++remaining;
    if (next_rank<rank || (rank==next_rank && upper>best_upper)) {
      rank=next_rank; best=i; best_upper=upper;
    }
  }
  p[0]=best; p[1]=remaining; p[2]=rival; p[3]=name_rival; p[4]=reachable;
  return true;
}
void field_decision(double* p) {
  const bool budget=p[11], unverified=p[12] || (budget && p[13]);
  const bool offset=p[14], peripheral=p[15];
  decide(p);
  if (budget) p[4]+=128;
  if (unverified) p[4]+=256;
  if (offset) p[4]+=512;
  if ((unverified || offset) && p[0]==3) p[0]=2;
  if (peripheral) { p[4]+=1024; p[0]=min(p[0],1); }
}
// REG-AUTO-FIELD-DECISION (tests/wasm-auto-fusion.test.mjs). A rival
// demoted by recall lane may outrank the displayed runner-up. Carry the
// actual rival, threat and physical offset directly into the decision.
template<bool packed> bool field_result(double* p,unsigned n) {
  using Row=FieldLayout<packed>;
  if(!index_ok(p[6],256) || !(p[9]==-1 || index_ok(p[9],4)) ||
      !(p[8]==-1 || index_ok(p[8],2))) return false;
  if (!field<packed>(p,n)) return false;
  const unsigned rival=unsigned(p[2]);
  p[19]=rival;
  p[20]=p[8]<0?p[3]:p[8];
  p[13]=p[4];
  p[14]=packed ? (unsigned(p[H])&18)!=0 : p[H+UnknownOffset];
  p[15]=packed ? (unsigned(p[H])&32)!=0 : p[H+Peripheral];
  p[0]=p[H+Row::odds];
  p[1]=rival!=0;
  p[2]=p[H+rival*Row::width+Row::odds];
  p[3]=p[16];
  p[4]=p[17];
  p[5]=p[18];
  p[8]=p[20];
  field_decision(p);
  return true;
}
// Static evidence for preset goals. The host supplies observation IDs and
// raw counts only. The strength columns are zero when a rule did not fire.
constexpr unsigned FieldRow = 60;
enum ProofSource { Missing, Explicit, Cached, Member };
// Fail closed. The presence of a malformed explicit proof or cache forbids
// retrying a lower priority source. Only cache records inherit field counts
// and then only if the recorded value was not a safe integer.
void select_proof(double* r) {
  constexpr double limit=9007199254740992.0;
  const auto safe=[](double v) { return index_ok(__builtin_fabs(v),limit); };
  ProofSource source=Missing;
  double loads=r[51], stores=r[52], offset=r[53];
  if (r[44]) {
    if (r[21]==31) source=Explicit;
    loads=r[22]; stores=r[23]; offset=r[24];
  } else if (r[45]) {
    if (r[46]==31) source=Cached;
    if (safe(r[47])) loads=r[47];
    if (safe(r[48])) stores=r[48];
    if (r[50]) offset=r[49];
  } else if (r[25] && r[54]==31) {
    source=Member;
  }
  r[40]=index_ok(loads,limit) ? loads : 0;
  r[41]=index_ok(stores,limit) ? stores : 0;
  r[55]=index_ok(offset,limit) && r[40]+r[41]>0 ? source : Missing;
}
double pointer_width(double w) {
  return index_ok(w, 9007199254740992.0) && w > 0 ? w : 8;
}
// REG-QUERY-FIELD (tests/wasm-query-field.test.mjs). A typed name such as
// maxHp can equal the property while the member behind it is only related.
// Slot 57 carries how the member (bits 0 to 4) and its property (5 to 9) met
// the typed words. A preset leaves the slot at zero and keeps its own rules.
enum Asked { Literal_ = 1, Sequence_ = 2, Words_ = 4, Spelling_ = 8, Plural_ = 16, Typed_ = 1024 };
bool preset_field(const double* p, double* r) {
  const double width = p[0];
  if (r[7]==-1) r[7]=0;
  if (!index_ok(r[7],15) || !index_ok(r[57],2048)) return false;
  const unsigned mask=unsigned(r[57]);
  const bool typed=mask & Typed_;
  const bool name=r[0], prop=r[3], primary=name || prop;
  const unsigned na=name && typed ? mask&31 : 0, pa=prop && typed ? (mask>>5)&31 : 0;
  const bool name_asked=(na & Literal_) && r[2], prop_asked=(pa & Literal_) && r[5];
  const bool beats=prop_asked && (!name_asked || ((pa & Spelling_) && !(na & Spelling_)));
  const bool own=name && !beats;
  const double value=own ? r[1] : r[4];
  const unsigned met=own ? na : pa;
  const unsigned kind=unsigned(r[7]);
  const unsigned type=kind==1 ? 1 : kind>=2 && kind<=6 ? 2 : kind>=7 && kind<=11 ? 3 : kind ? 4 : 0;
  const bool intent=primary || r[9] || r[10];
  r[26]=type;
  const bool exact=own ? r[2] : r[5], literal=met & Literal_;
  r[27]=!primary ? 0 : literal && exact ? (met & Spelling_ ? 4 : 5) : literal && (met & Sequence_) ? 6 :
      literal && (met & Words_) ? 7 : exact && (!typed || value>=0.85) ? 1 : value>=0.6 ? 2 : 3;
  r[28]=r[27]>=4 ? 1 : r[27]==3 ? max(0.3,value) : value;
  r[29]=prop ? own ? min(0.2,r[4]) : r[4] : 0;
  r[30]=r[6]==1 ? 1 : !primary && r[6]==-1 ? -1 : 0;
  r[31]=r[8];
  const bool storage=r[8]!=-1 && index_ok(r[16],9007199254740992.0) && r[16]>0 && r[16]<=width;
  r[32]=!storage ? 0 : !p[1] ? 1 : type==1 || type==2 ? 0 : 2;
  r[33]=r[9]; r[34]=r[10] ? r[11] : 0;
  r[35]=r[12]>=2 ? min(1,r[12]/4) : 0;
  r[36]=min(1,r[13]/3); r[37]=min(1,r[14]/3);
  r[38]=!r[15] || name_asked || prop_asked ? 0 : r[56] ? 2 : 1;
  r[39]=r[17] && r[18] ? 1 : r[17] || r[18] ? 0.7 : 0;
  const auto plural=[](unsigned hit,double score,double least) { return (hit & Plural_) && score>=least; };
  r[58]=(name_asked || prop_asked) | ((na & Literal_ && na & Sequence_) || (pa & Literal_ && pa & Sequence_))<<1 |
      ((na & Literal_ && na & Words_) || (pa & Literal_ && pa & Words_))<<2 |
      (plural(na,r[1],0.7) || plural(pa,r[4],0.7))<<3 | (plural(na,r[1],0.89) || plural(pa,r[4],0.89))<<4;
  select_proof(r);
  const bool eligible=intent && !r[19] && !r[20];
  r[42]=!eligible ? 0 : p[2] ? (r[25] ? 2 : 0) : r[55]!=0;
  r[43]=prop && (!own || r[0]==2);
  return true;
}
bool preset_fields(double* p, unsigned n) {
  p[0]=pointer_width(p[0]);
  for (unsigned i=0;i<n;++i) if (!preset_field(p,p+H+FieldRow*i)) return false;
  return true;
}

// REG-QUERY-LANES (tests/wasm-query-field.test.mjs). A typed name keeps its
// exact owners in front. Weaker spellings stay visible in a separate lane
// unless the exact ones carry more evidence against them. Rows are followed
// by all likelihood ratios and the UTF-16 keys that settle equal matches.
constexpr unsigned LaneRow=7;
enum LaneFlag { AskedName=1, AskedSpelling=2, OwnSpelling=4, AskedSequence=8, AskedWords=16,
                AskedPlural=32, PluralSequence=64, CxxMember=128 };
bool narrow_fields(double* p,unsigned words,unsigned n,unsigned ratios) {
  if (!index_ok(p[0],4097) || !index_ok(p[1],9007199254740992.0) || words<H+n*LaneRow+ratios) return false;
  const unsigned rescue=unsigned(p[0]), chars=words-H-n*LaneRow-ratios;
  double* const rows=p+H;
  const double* lr=rows+n*LaneRow;
  const double* const keys=lr+ratios;
  const auto row=[rows](unsigned i) { return rows+i*LaneRow; };
  unsigned left=ratios;
  for (unsigned i=0;i<n;++i) {
    double* r=row(i);
    if (!index_ok(r[0],256) || !index_ok(r[1],chars+1.0) || !index_ok(r[2],chars+1.0) ||
        r[1]+r[2]>chars || !index_ok(r[3],left+1.0)) return false;
    double product=1;
    for (unsigned k=0;k<unsigned(r[3]);++k) if (lr[k]>0 && lr[k]<1) product*=lr[k];
    lr+=unsigned(r[3]);
    left-=unsigned(r[3]);
    r[3]=product;
    r[4]=r[5]=0;
  }
  if (left) return false;
  const auto flags=[&](unsigned i) { return unsigned(row(i)[0]); };
  const auto demote=[&](unsigned pool,unsigned strong) {
    double best=0;
    for (unsigned i=0;i<n;++i) if ((flags(i)&pool) && (flags(i)&strong)) best=max(best,row(i)[3]);
    if (!best) return;
    for (unsigned i=0;i<n;++i)
      if ((flags(i)&pool) && !(flags(i)&strong) && best>=row(i)[3]) row(i)[4]=1;
  };
  unsigned exact=0, spelled=0, asked=0, out=0;
  const auto append=[&](unsigned pool) {
    for (unsigned i=0;i<n;++i) if (flags(i)&pool) { row(out++)[6]=i; row(i)[5]=1; }
  };
  for (unsigned i=0;i<n;++i) if (flags(i)&AskedName) { ++exact; spelled+=(flags(i)&AskedSpelling)!=0; }
  unsigned rescued=0;
  if (exact) {
    demote(AskedName,AskedSpelling);
    demote(AskedName,OwnSpelling);
    append(AskedName);
    // A key names one candidate; a second row with an exact key is the same member.
    const auto compare=[&](unsigned i,unsigned j) {
      const double *a=row(i), *b=row(j);
      for (unsigned k=0;k<a[2] && k<b[2];++k) {
        const double x=keys[unsigned(a[1])+k], y=keys[unsigned(b[1])+k];
        if (x!=y) return x<y ? -1 : 1;
      }
      return a[2]<b[2] ? -1 : a[2]>b[2];
    };
    for (unsigned i=0;i<n;++i) {
      if (row(i)[5] || !(flags(i)&(AskedSequence | AskedWords))) continue;
      bool same=false;
      for (unsigned j=0;j<exact && !same;++j) same=!compare(i,unsigned(row(j)[6]));
      if (same) { row(i)[5]=1; continue; }
      unsigned at=exact+rescued;
      const auto before=[&](unsigned j) {
        const bool x=flags(i)&AskedSequence, y=flags(j)&AskedSequence;
        return x!=y ? x : compare(i,j)<0;
      };
      while (at>exact && before(unsigned(row(at-1)[6]))) --at;
      if (at>=exact+rescue) continue;
      if (rescued<rescue) ++rescued;
      for (unsigned j=exact+rescued-1;j>at;--j) row(j)[6]=row(j-1)[6];
      row(at)[6]=i;
    }
    for (unsigned j=exact;j<exact+rescued;++j) {
      double* r=row(unsigned(row(j)[6]));
      r[4]=r[5]=1;
    }
    out=exact+rescued;
  } else {
    append(AskedSequence | AskedWords);
    if (out) demote(AskedSequence | AskedWords,AskedSequence);
    else {
      append(AskedPlural);
      if (out) demote(AskedPlural,PluralSequence);
    }
  }
  asked=out;
  unsigned structural=0;
  if (asked) {
    for (unsigned i=0;i<n;++i) if ((flags(i)&CxxMember) && !row(i)[5]) {
      row(i)[4]=1;
      row(out++)[6]=i;
      ++structural;
    }
  } else for (;out<n;++out) row(out)[6]=out;
  const double universe=p[1];
  const bool narrowed=asked && (asked<n || asked<universe);
  p[0]=out; p[1]=exact; p[2]=spelled; p[3]=asked; p[4]=rescued; p[5]=structural; p[6]=narrowed;
  p[7]=narrowed ? (exact ? exact : asked) : universe;
  return true;
}

// The order is the fieldCodes dictionary in auto-fusion-wasm.js. Likelihoods,
// caps and group membership still come from the authenticated registry.
enum FieldCode { NameExact, NameStrong, NameWeak, PropertyName, Declared, Numeric, Conflict,
  Storage, SizeFits, Category, ClassName, Siblings, Selectors, Strings, ThirdParty, Library,
  Accessor, Proven, LegacyAccess, FieldCodes };
constexpr unsigned FieldInput=23, FieldItems=13, FieldSummary=20;
constexpr unsigned FieldScore=H+W*FieldItems, FieldOutput=FieldSummary+FieldScore;
bool score_fields(double* p, unsigned words, unsigned n, unsigned m, bool rank_only) {
  if (!n || n>2048 || m>8192) return false;
  const unsigned prefix=H+12*FieldCodes+2*m;
  // REG-AUTO-PRESET-FUSION (tests/wasm-auto-fusion.test.mjs). A short last
  // record must fail before expansion. Read all packed inputs into a local row
  // first: the final detailed output overlaps its own packed observation.
  if (words!=prefix+n*(rank_only ? FieldInput : FieldOutput)) return false;
  p[0]=pointer_width(p[0]);
  const double* curve=p+H+12*FieldCodes;
  double registry[FieldCodes][W]{};
  for (unsigned i=0;i<FieldCodes;++i) {
    if (!expand_item(p+H+12*i,registry[i])) return false;
  }
  double scratch[H+W*FieldItems];
  const double* in=p+words-n*FieldInput;
  for (unsigned i=0;i<n;++i,in+=FieldInput) {
    double r[FieldRow]{};
    if (!index_ok(in[0],131072)) return false;
    const unsigned flags=unsigned(in[0]);
    r[0]=flags & 3;
    constexpr unsigned bits[]={2,3,5,9,10,15,17,18,19,20,25,44,45,50,56};
    constexpr unsigned values[]={1,4,6,7,8,11,12,13,14,16,21,22,23,24,46,47,48,49,51,52,53,54};
    for (unsigned j=0;j<15;++j) r[bits[j]]=(flags>>(j+2))&1;
    for (unsigned j=0;j<22;++j) r[values[j]]=in[1+j];
    if (!preset_field(p,r)) return false;
    double* result=p+prefix+(rank_only ? 2 : FieldSummary)*i;
    double* f=rank_only ? scratch : p+prefix+n*FieldSummary+i*FieldScore;
    f[0]=p[3]; f[1]=p[4]; f[2]=p[5];
    unsigned count=0;
    const auto add=[&](unsigned code,double strength) {
      double* row=f+H+W*count++;
      for (unsigned j=0;j<W;++j) row[j]=registry[code][j];
      row[Strength]=strength;
    };
    if (r[27]) add(unsigned(r[27])-1,r[28]);
    if (r[3]) add(PropertyName,r[29]);
    if (r[30]) add(r[30]>0 ? Declared : Conflict,1);
    if (r[31] && !__builtin_isnan(r[31])) add(r[31]>0 ? Numeric : Conflict,1);
    if (r[32]) add(r[32]==1 ? Storage : SizeFits,0.6);
    if (r[33]) add(Category,1);
    if (r[10]) add(ClassName,r[34]);
    if (r[35]) add(Siblings,r[35]);
    if (r[36]) add(Selectors,r[36]);
    if (r[37]) add(Strings,r[37]);
    if (r[38]) add(r[38]==2 ? ThirdParty : Library,1);
    if (r[39]) add(Accessor,r[39]);
    if (r[42]) add(r[42]==1 ? Proven : LegacyAccess,1);
    if (!fuse(f,count,m,FieldCodes,curve,rank_only)) return false;
    if (rank_only) {
      result[0]=f[2]; result[1]=f[1];
    } else {
      // Group the presentation columns together for a single copy before
      // scratch reset. The native score blocks are decoded in place.
      result[0]=r[10];
      for (unsigned j=0;j<18;++j) result[1+j]=r[26+j];
      result[19]=r[55];
    }
  }
  return true;
}
// Downgrade confirmations when a still-unverified candidate can overtake.
// Address IDs belong to a dense, batch-local dictionary. ID zero means
// unknown and must never collapse unrelated, addressless candidates.
bool finish_functions(double* p, unsigned n) {
  unsigned count=0, ties=0;
  bool threat=false;
  for (unsigned i=0;i<n;++i) {
    double* r=p+H+7*i;
    if (!index_ok(r[0],n+1)) return false;
    if (i && !r[1] && !r[6] && r[2]+log(4000)>=p[1]-log(20)) threat=true;
    if (r[0]) {
      double& seen=p[H+(unsigned(r[0])-1)*7+5];
      if (seen) continue;
      seen=1;
    }
    p[H+7*(count++)+6]=i;
    if (r[3]>0 && r[4]>=0.99) ++ties;
  }
  if (p[0]==3 && p[4] && threat) {
    p[0]=p[2]>=0.85 && p[3]>=log(4) ? 2 : 1;
    p[6]=1; p[7]=p[5];
  }
  // REG-TEXT-FOCUS (tests/pinpoint-text-focus.test.mjs). The function
  // mentions the goal among many other texts: TextFocus in auto_function.cpp.
  if (p[10] && p[0]>1) p[0]=1;
  else p[10]=0;
  // REG-RELAY-UNSETTLED (tests/member-joint-answer.test.mjs): the question asks where
  // a value changes, and this function only has texts about it and stores nothing.
  // moon-buggy's score table, kapman's label and lordsawar's report of the
  // turn were "likely" at 0.93 to 0.97. All four with a known answer were wrong.
  if (p[17] && p[0]>1) p[0]=1;
  else p[17]=0;
  // REG-NAMED-VALUE-FIRST (tests/goal-more-quantities.test.mjs). cdogs-sdl listed
  // the function that adds ammunition first, for a value changed next to its
  // name, and answered with one that only mentions the word. In 82 programs with
  // known functions a first row with both a name and a visible change of the value
  // was right 25 times of 55, the answer 5 times. A name alone (4 of 36) can be
  // the name of a picture, as 「all_num_hp01_0_1_1」 in YWP; a change alone 2 of 24.
  // Nothing settled gives way: a verdict above ambiguous, or several verified.
  // Without any answer the first row was right 3 times of 12, so it is shown,
  // as an unsettled one: endless-sky and lgeneral had none for money and experience.
  // REG-MEMBER-JOINT (tests/member-joint-answer.test.mjs): p[12] is the first row
  // of the list with its points for a saved key (11) or a label (16) and for the change
  // (14), p[15] the form that leads() in member_rank.cpp takes for the answer. The list
  // adds up texts of every kind: answers from its first row were right for 26 of 152
  // questions about 82 programs with known functions, answers from the form for 39.
  // A key under which the program saves the value names it best.
  double pick=-1;
  if (p[0]<=1 && ties<2) {
    const bool first=p[12]>=0 && p[14]>=12;
    pick=first && p[11]>=12 ? p[12] : p[15]>=0 ? p[15] : first && p[16]>=12 ? p[12] : -1;
  }
  if (pick>=0 && !index_ok(pick,n)) return false;
  p[13]=pick;
  if (pick>=0) p[0]=1;
  p[8]=count; p[9]=ties;
  return true;
}
// REG-SAVED-VALUE-FORM (tests/saved-value-answer.test.mjs): a game saves "coin" (56
// points), and a function that a label and the form of a change put before it has
// 105. The key is what the program itself calls the value, so rows which rank by a
// form (2) without a saved place (1) of their own do not hide it. Other rows do.
bool saved_row(double* p, unsigned n) {
  p[0]=-1;
  for (unsigned i=0;i<n;++i) {
    if (!index_ok(p[H+i],4)) return false;
    const unsigned row=unsigned(p[H+i]);
    if (p[0]<0 && (row&1)) p[0]=i;
    if (!row) break;
  }
  return true;
}
// REG-SAVED-VALUE-ANSWER (tests/saved-value-answer.test.mjs): the value that the
// program saves under a matching name against the answer found so far.
// In: 0 another key fits the same function, 1 points of the best reason (NaN:
// none), 2 the place has a key, 3 the question asks for more than the value,
// 4 verdict so far (-1: no answer), 5 that answer is a place too.
// Out: 6 the saved value is the answer, 7 its verdict, 8 number of its writers.
// n ranked functions: score, place (0: none, 1: the place of the first).
// m writes: by the first function, only copies the save, points, first byte,
// bytes (NaN: all), row of the access it belongs to, out: position in the answer
// or -1. An access comes first and its further writes follow it.
bool saved_value(double* p, unsigned n, unsigned m) {
  constexpr unsigned Write=7;
  double* rows=p+H;
  double* writes=rows+2*n;
  bool rival=p[0]!=0;
  for (unsigned i=1;i<n;++i) rival|=rows[2*i+1]>1 && rows[2*i]>=0.85*rows[0];
  const auto before=[&](const double* a,const double* b) {
    if (a[0]!=b[0]) return a[0]>b[0];
    if (a[1]!=b[1]) return a[1]<b[1];
    return a[2]>b[2];
  };
  const double* first=writes;
  for (unsigned i=0;i<m;++i) {
    const double* w=writes+Write*i;
    if (w[5]!=i && (!i || w[5]!=w[5-int(Write)])) return false;
    if (w[5]==i && before(w,first)) first=w;
  }
  // Another part of the same saved cell is another value.
  const auto same=[&](const double* w) {
    return __builtin_isnan(w[4]) || __builtin_isnan(first[4]) || (w[3]<first[3]+first[4] && first[3]<w[3]+w[4]);
  };
  // REG-SAVED-VALUE-PARTS (tests/saved-value-answer.test.mjs): a function counts
  // once, by its first write that touches the answer.
  unsigned count=0;
  double taken=-1;
  for (unsigned i=0;i<m;++i) {
    double* w=writes+Write*i;
    w[6]=-1;
    if (w[5]==taken || !same(w)) continue;
    taken=w[5];
    ++count;
    w[6]=0;
  }
  for (unsigned i=0;i<m;++i) {
    double* w=writes+Write*i;
    if (w[6]<0) continue;
    for (unsigned j=0;j<m;++j) {
      const double* o=writes+Write*j;
      if (j!=i && o[6]>=0 && (before(o,w) || (j<i && !before(w,o)))) ++w[6];
    }
  }
  // Fewer points than a plain reset: dozens of functions write the place, so it
  // singles out nobody. A key is a name, no proof of a meaning: never confirmed.
  const bool telling=__builtin_isnan(p[1]) || p[1]>=18;
  const bool likely=p[2] && !rival && telling && !p[3];
  p[6]=p[4]<=1 || (p[4]==2 && p[5] && likely);
  p[7]=likely ? 2 : 1;
  p[8]=count;
  return true;
}
// REG-CONTAINER-HEAD (tests/goal-own-code.test.mjs): x0+8 of an unknown object
// is the reference count or the first word of any class. Three unrelated
// functions that write it made it the answer for attack, damage and cooldown
// of one game. An odd offset (x8+7 for stamina) is a flag or the length byte of
// a string. Below 15% (one star) the functions about the goal do not speak for
// the place. Without an owner such a place stays listed but is no answer.
// In: 0 functions were ranked; n rows: probability, offset, 1 unknown object |
// 2 head of many objects. Out: the last column says that the place may answer.
bool answering(double* p, unsigned n) {
  for (unsigned i=0;i<n;++i) {
    double* r=p+H+4*i;
    if (!index_ok(r[2],4)) return false;
    const unsigned flags=unsigned(r[2]);
    const bool odd=r[1]*0.5!=__builtin_floor(r[1]*0.5), weak=p[0] && !(r[0]>=0.15);
    r[3]=!((flags&1) && (weak || odd || (flags&2)));
  }
  return true;
}
#include "auto_location.hpp"
} // namespace

extern "C" HEX_WASM_EXPORT("hex_auto_fusion")
HexStatus hex_auto_fusion(double* p, uint32_t bytes, uint32_t cmd, uint32_t n, uint32_t m) {
  if (!valid(p, bytes)) return HEX_ERR_INVALID_ARG;
  if (cmd == 26 || cmd == 27) {
    if (m || !n || n>4096 || bytes!=8*(H+n*PackedWidth)) return HEX_ERR_INVALID_ARG;
    return (cmd==26 ? field<true>(p,n) : field_result<true>(p,n)) ? HEX_OK : HEX_ERR_INVALID_ARG;
  }
  if (cmd == 20 && !m && n && n<=4096 && bytes==8*(H+n*FieldWidth))
    return field_result<false>(p,n) ? HEX_OK : HEX_ERR_INVALID_ARG;
  if (cmd == 24 || cmd == 25)
    return score_fields(p,bytes/8,n,m,cmd==24) ? HEX_OK : HEX_ERR_INVALID_ARG;
  if (cmd == 40 && n<=140000 && m<=1048576)
    return narrow_fields(p,bytes/8,n,m) ? HEX_OK : HEX_ERR_INVALID_ARG;
  if (cmd == 21) return compact_fusion(p,bytes/8,n,m) ? HEX_OK : HEX_ERR_INVALID_ARG;
  if (cmd == 28 && n && n<=4096 && m && m<=4096 && bytes==8*(H+2*n+7*m))
    return saved_value(p,n,m) ? HEX_OK : HEX_ERR_INVALID_ARG;
  if (cmd == 41 && !m && n && n<=100000 && bytes==8*(H+4*uint64_t(n)))
    return answering(p,n) ? HEX_OK : HEX_ERR_INVALID_ARG;
  if (cmd == 42 && !m && n && n<=4096 && bytes==8*(H+uint64_t(n)))
    return saved_row(p,n) ? HEX_OK : HEX_ERR_INVALID_ARG;
  if (cmd == 16 && !m) return fuse_batch(p,bytes/8,n) ? HEX_OK : HEX_ERR_INVALID_ARG;
  if (cmd >= 9) return location::dispatch(p,bytes,cmd,n,m) ? HEX_OK : HEX_ERR_INVALID_ARG;
  if (cmd == 7 && n <= 20000 && bytes == 8*(H+n*FieldRow)) {
    return preset_fields(p,n) ? HEX_OK : HEX_ERR_INVALID_ARG;
  }
  if (cmd == 8 && n <= 140000 && bytes == 8*(H+n*7)) {
    return finish_functions(p,n) ? HEX_OK : HEX_ERR_INVALID_ARG;
  }
  if (cmd == 0 && n <= 1024 && m <= 8192 && bytes == 8*(H + n*W + 2*m)) {
    return fuse(p, n, m, n) ? HEX_OK : HEX_ERR_INVALID_ARG;
  }
  if ((cmd == 2 || cmd == 3) && n <= 116502 && m <= 1048576 && bytes == 8*(H + 9*n + m)) {
    return rank(p, n, m, cmd == 3) ? HEX_OK : HEX_ERR_INVALID_ARG;
  }
  if (cmd == 4 && n <= 200000 && bytes == 8*(H + 4*n)) {
    // The initial shortlist needs only four flag columns.
    unsigned exact=0,primary=0,literal=0,anonymous=0;
    for (unsigned i=0;i<n;++i) {
      auto* r=p+H+4*i;
      if (r[Exact]) ++exact;
      if (!r[Recall]) {
        ++primary;
        if (r[Literal]) ++literal;
        if (r[Anonymous]) ++anonymous;
      }
    }
    const double base=p[0] ? p[0] : n;
    p[0]=exact ? exact : primary && literal==primary ? primary :
        max(1,base-(anonymous<primary ? anonymous : 0));
    return HEX_OK;
  }
  if (cmd == 5 && n && n <= 4096 && bytes == 8*(H+n*FieldWidth)) {
    field<false>(p,n);
    return HEX_OK;
  }
  if ((cmd == 1 || cmd == 6) && bytes == H*8 && index_ok(p[6], 256) && (p[9] == -1 || index_ok(p[9], 4))) {
    if (p[16]) {
      p[0]=0; p[1]=0; p[2]=1; p[3]=0; p[4]=2048; // no candidate
    } else if (cmd == 6) field_decision(p);
    else {
      // REG-LOCATION-OBJECT (tests/pinpoint-location-object.test.mjs). An
      // offset in an unidentified object is not one place: flare's +0x28 at
      // 0.98 was "likely" for attack, damage, item and cooldown at once, and
      // is the size of a std::map. Keep it as an ambiguous candidate.
      decide(p);
      if (p[17] && p[0]) { p[0] = min(p[0],1); p[4] += 4096; }
    }
    return HEX_OK;
  }
  return HEX_ERR_INVALID_ARG;
}
