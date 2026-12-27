#include "hex_abi.hpp"
#include "auto_symbol_digest.hpp"

#if defined(HEX_UNIFIED_WASM)
namespace hex::runtime { Arena* shared_scratch_arena(); }
#endif

namespace {

enum Class : uint32_t { Application = 0, Runtime = 2, Generated = 5, Unknown = 6 };
enum Signal : uint32_t {
  Objc = 1, Swift = 2, Writes = 4, Fields = 8, Entry = 16, NoVendor = 32, RuntimeImport = 64,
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
// REG-RECOGNITION-EVIDENCE (wasm-auto-recognition.test.mjs). A j_
// thunk with a runtime import only reports its generated name. Fields
// affect the score but never contribute a state-write reason.
uint32_t evidence(uint32_t cls, uint32_t flags) {
  if (cls == Generated) return 64;
  if (cls == Runtime) return 128;
  return (flags & (Objc | Swift | Writes)) | ((flags & (Entry | NoVendor | RuntimeImport)) >> 1);
}
}  // namespace

// [rows][concatenated UTF-16 names]. Only primitive input fields cross this
// boundary. The caller owns the evidence strings and fingerprint objects.
extern "C" HEX_WASM_EXPORT("hex_auto_recognition")
HexStatus hex_auto_recognition(uint8_t* block, uint32_t bytes, uint32_t count) {
  const bool reasons = count >> 31;
  count &= 0x7fffffffu;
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
    const uint32_t flags = rows[i].flags;
    if (n > remaining || flags > (reasons ? 127u : 63u)) return HEX_ERR_INVALID_ARG;
    recognize(rows[i], {names, n});
    if (reasons) rows[i].name_length = evidence(rows[i].flags, flags);
    names += n;
    remaining -= n;
  }
  return remaining == 0 ? HEX_OK : HEX_ERR_INVALID_ARG;
}

// Input: symbol and window end addresses followed by UTF-16 symbol names.
// Word 2 stores owner count in the high half and UTF-16 length in the low
// half. Only a unique IMP owner may identify a class in a fingerprint.
// Output: nonnegative extent, Swift descriptor length and unique-owner flag.
namespace {
// REG-SYMBOL-DIGEST (wasm-auto-recognition.test.mjs). UINT64_MAX rounds
// to 2^64 as a JS Number. Its JSON spelling is 18446744073709552000.
// Use the engine formatter outside the safe integer domain.
bool symbol_hash(const uint16_t* owner, unsigned cls, const uint16_t* name, unsigned prefix,
                 uint64_t size, uint64_t& hash) {
  unsigned units;
  if (size <= 9007199254740991ull) {
    uint8_t digits[16];
    unsigned pos = sizeof(digits);
    do {
      digits[--pos] = '0' + size % 10;
      size /= 10;
    } while (size);
    hash = hex::analysis::symbol_digest(owner,cls,name,prefix,digits+pos,sizeof(digits)-pos,units);
  } else {
    uint8_t buffer[512];
    hex::Arena arena;
    arena.init_fixed(buffer,sizeof(buffer));
    hex::StringView text;
    if (hex::identity::stable_stringify(arena,hex::identity::JsonValue::make_number(double(size)),&text)
        != HEX_OK) return false;
    hash = hex::analysis::symbol_digest(owner,cls,name,prefix,
        reinterpret_cast<const uint8_t*>(text.data()),text.size(),units);
  }
  // Preserve symbolHashes' 4 MiB scalar budget, counted after JSON escaping.
  return 12 + 3*units <= 4194304u;
}

HexStatus symbol_windows(uint64_t* data, uint32_t bytes, uint32_t n, bool classify) {
  // REG-RECOGNITION-PLAN (wasm-auto-recognition.test.mjs). Only rows
  // with authoritative metadata occupy a digest slot. A repeated name
  // without an owner must not inherit the preceding symbol's digest.
  const bool sparse = classify && (n >> 31);
  // REG-SYMBOL-PALETTE (wasm-auto-recognition.test.mjs). The only
  // independent inputs after name matching are two metadata bits. Share
  // one decision per (class, metadata) pair, including the evidence ID.
  // In particular a runtime name can still have a unique ObjC owner.
  const bool palette = sparse && (n & 0x40000000u);
  // REG-SYMBOL-DIGEST. Bit 29 extends the palette packet. Each name
  // is followed by a UTF-16 class string. No metadata crosses the bridge
  // again for hashing. Other modes retain their original row layout.
  const bool packed = palette && (n & 0x20000000u);
  const bool external = packed && (n & 0x10000000u);
  if (sparse) n &= packed ? 0x0fffffffu : 0x3fffffffu;
  unsigned digest = 0;
  const unsigned stride = classify && !palette ? 5 : 3;
  constexpr unsigned decisions=4*(Unknown+1);
  const unsigned extra=palette ? decisions*sizeof(Row) : 0;
  const auto addr = reinterpret_cast<uintptr_t>(data);
  if (!addr || (addr & 7u) || !n || n > 8192 || bytes > 2097152u ||
      (bytes & 1u) || n*stride*8 + extra > bytes) return HEX_ERR_INVALID_ARG;
#if defined(HEX_UNIFIED_WASM)
  const auto* arena = hex::runtime::shared_scratch_arena();
  const auto base = reinterpret_cast<uintptr_t>(arena->base());
  if (addr < base || bytes > arena->used() || addr - base > arena->used() - bytes) return HEX_ERR_INVALID_ARG;
#elif defined(__wasm__)
  if (uint64_t(addr) + bytes > uint64_t(__builtin_wasm_memory_size(0)) * 65536u) return HEX_ERR_INVALID_ARG;
#endif
  auto* table = reinterpret_cast<Row*>(data + stride*n);
  auto* p = reinterpret_cast<const uint16_t*>(reinterpret_cast<uint8_t*>(table)+extra);
  unsigned remaining = (bytes - n*stride*8 - extra)/2;
  uint32_t seen = 0;
  for (unsigned i=0; i<n; ++i) {
    auto* r = data+stride*i;
    // REG-SYMBOL-EXCLUSIVE. A carried end must have zero low bits.
    const bool top=unsigned(r[2])>>31;
    if (top && r[1]) return HEX_ERR_INVALID_ARG;
    const unsigned len = unsigned(r[2]) & (packed ? 0x7ffffu : 0x7fffffffu);
    const unsigned owner = packed ? (unsigned(r[2]) >> 19) & 0xfffu : 0;
    if ((external && owner) || owner > remaining || len > remaining - owner) return HEX_ERR_INVALID_ARG;
    // REG-SYMBOL-STREAM (tests/wasm-auto-recognition.test.mjs): merging
    // the two passes must still reject a 524288-unit classifier name.
    if (classify && len > (1048576 - sizeof(Row))/2)
      return HEX_ERR_INVALID_ARG;
    r[2] = (r[2] >> 32) == 1;
    unsigned j = len;
    while (j && p[j-1] >= '0' && p[j-1] <= '9') --j;
    bool method = j < len && j > 9 && Name{p,len}.at(j-9,"::method_",false);
    for (unsigned k=0; method && k<j-9; ++k) {
      const auto c = p[k];
      if (c == 10 || c == 13 || c == 0x2028 || c == 0x2029) method = false;
    }
    // For the entire address space the public Number extent is the
    // same for UINT64_MAX and 2^64. Avoid producing a wrapped zero.
    r[0] = top ? (r[0] ? uint64_t(0)-r[0] : ~uint64_t(0)) : r[1]>r[0] ? r[1]-r[0] : 0;
    r[1] = method ? j-9 : 0;
    if (classify) {
      const uint32_t flags = NoVendor | (r[2] ? Objc : 0u) | (method ? Swift : 0u);
      if (sparse && !packed && (flags & (Objc|Swift))) r[1] |= uint64_t(++digest)<<32;
      Row decision{flags,len,0,0};
      recognize(decision,{p,len});
      if (palette) {
        const unsigned metadata=flags&(Objc|Swift);
        const unsigned index=4*decision.flags+metadata;
        if (!(seen & (1u<<index))) {
          seen |= 1u<<index;
          decision.name_length=packed ? evidence(decision.flags,flags) :
              decision.flags==Generated ? 4u : decision.flags==Runtime ? 5u : metadata;
          table[index]=decision;
        }
        if (packed) {
          const unsigned cls = metadata & Objc ? owner : 0;
          const double size = double(r[0]);
          // External JSON scalar pages still request every metadata row
          // in source order, including a unique owner with an empty class.
          const bool present = external ? metadata != 0 : cls || method;
          r[2] = 0;
          if (present && !external && !symbol_hash(p+len,cls,p,unsigned(r[1]),r[0],r[2]))
            return HEX_ERR_RESOURCE_LIMIT;
          __builtin_memcpy(r,&size,sizeof(size));
          r[1] |= uint64_t(index | (present ? 32u : 0u)) << 32;
        } else {
          r[2]=(uint64_t(metadata&Objc)<<32) | index;
        }
      } else {
        r[2] = (uint64_t(flags)<<32) | decision.flags;
        __builtin_memcpy(r+3, &decision.confidence, sizeof(double));
        __builtin_memcpy(r+4, &decision.score, sizeof(double));
      }
    }
    remaining -= len+owner;
    p += len+owner;
  }
  return remaining == 0 ? HEX_OK : HEX_ERR_INVALID_ARG;
}

}  // namespace

extern "C" HEX_WASM_EXPORT("hex_auto_symbol_windows")
HexStatus hex_auto_symbol_windows(uint64_t* data, uint32_t bytes, uint32_t n) {
  return symbol_windows(data,bytes,n,false);
}

// As above, but owner count is zero when there is no class. Words 2..4
// return the class ID and evidence mask, confidence and score respectively.
extern "C" HEX_WASM_EXPORT("hex_auto_recognize_symbols")
HexStatus hex_auto_recognize_symbols(uint64_t* data, uint32_t bytes, uint32_t n) {
  return symbol_windows(data,bytes,n,true);
}

namespace {
using U=uint32_t;
double minimum(double a,double b) { return a<b?a:b; }
double maximum(double a,double b) { return a>b?a:b; }
double unit(double x) { return __builtin_isfinite(x)?minimum(1,maximum(0,x)):0; }
double similarity(double a,double b) { return a>0 && b>0?minimum(a,b)/maximum(a,b):-1; }
bool equal(double a,double b) { return a && a==b; }

// Signal order is shared with auto-knowledge.js. Group maxima avoid counting
// correlated instruction and runtime features as independent observations.
constexpr double weights[]={.46,.16,.24,.10,.12,.08,.38,.12,.08,.06,.06,.05,.05,.06,.08,.08,.06,.04};
constexpr U groups[]={0,1,2,2,2,2,3,4,4,5,5,5,5,6,7,7,7,8};
struct Scoring {
  double high[9],weight[9],sum[9],rank[18];
  U mask,count;
  void add(U i,double value,double* order) {
    if(!(value>=0)) return;
    const U g=groups[i];
    if(value>=.9 && (g==0 || (g>=2 && g<=4))) mask|=1u<<g;
    const auto w=weights[i];
    high[g]=maximum(high[g],w);
    weight[g]+=w;
    sum[g]+=w*value;
    if(value>=.75) {
      U j=count++;
      while(j && rank[j-1]<w*value) {
        order[j]=order[j-1];rank[j]=rank[j-1];--j;
      }
      order[j]=i;rank[j]=w*value;
    }
  }
  double confidence() {
    double total=0,weighted=0;
    for(U i=0;i<9;++i) if(weight[i]) {
      weighted+=sum[i]/weight[i]*high[i];
      total+=high[i];
    }
    return total?weighted/total:0;
  }
};
struct Bag { const U* ids; U n; };
struct Fingerprint {
  double* r;
  Bag inputs[10];
  bool parse(const U*& stream,const U* end) {
    for(U i=0;i<10;++i) {
      if(stream==end) return false;
      const U n=*stream++;
      if(n>U(end-stream)) return false;
      inputs[i]={stream,n};
      stream+=n;
    }
    return true;
  }
};
double overlap(Bag a,Bag b,U* marks) {
  if(!a.n || !b.n) return -1;
  U hit=0,total=0;
  for(U i=0;i<a.n;++i) if(!marks[a.ids[i]]) { ++total;marks[a.ids[i]]=1; }
  for(U i=0;i<b.n;++i) {
    auto& mark=marks[b.ids[i]];
    if(mark==1) ++hit;
    if(!mark) ++total;
    mark=2;
  }
  for(U i=0;i<a.n;++i) marks[a.ids[i]]=0;
  for(U i=0;i<b.n;++i) marks[b.ids[i]]=0;
  return double(hit)/total;
}
void compare(const Fingerprint& source,const Fingerprint& target,U* marks) {
  auto* a=source.r;
  auto* b=target.r;
  // Metadata rows are overwritten with confidence, identity and ordered
  // reasons only after consuming their fields.
  double reasons[18];
  if(a[0] && b[0] && a[0]!=b[0]) { b[0]=b[1]=b[2]=0;return; }
  const bool sized=__builtin_isfinite(a[1]) && a[1]>0 && a[1]==b[1];
  double score=1;
  U identity=1,count=1;
  reasons[0]=18;
  if(!sized || !equal(a[2],b[2])) {
    Scoring s{};
    const bool norm=sized && equal(a[3],b[3]);
    const auto reloc=minimum(a[9],b[9]);
    if(norm) s.add(0,reloc,reasons);
    else {
      const auto& x=source.inputs[0];
      const auto& y=target.inputs[0];
      U hit=0;
      if(x.n && y.n) {
        for(U i=0;i<x.n && i<y.n;++i) if(x.ids[i]==y.ids[i]) ++hit;
        s.add(1,hit/maximum(x.n,y.n),reasons);
      }
    }
    for(U i=4;i<=8;++i) if(a[i] && b[i]) s.add(i-2,a[i]==b[i],reasons);
    double cfg=0;
    U fields=0;
    for(U i=10;i<15;++i) {
      double r=similarity(a[i],b[i]);
      if(r>=0) { cfg+=r;++fields; }
    }
    if(fields) s.add(7,cfg/fields,reasons);
    for(U i=1;i<10;++i) s.add(7+i,overlap(source.inputs[i],target.inputs[i],marks),reasons);
    s.add(17,similarity(a[1],b[1]),reasons);
    score=s.confidence();
    const U strong=__builtin_popcount(s.mask);
    const bool semantic=equal(a[8],b[8]);
    if(!strong) score=minimum(score,.59);
    if(norm && reloc==1) score=maximum(score,.985);
    if(semantic && strong>=2) score=maximum(score,.9);
    if(equal(a[4],b[4]) && equal(a[6],b[6]) && strong>=2) score=maximum(score,.86);
    if(!norm && strong<2) score=minimum(score,.77);
    if(reloc<1 && strong<2) score=minimum(score,.7);
    score=unit(score);
    identity=norm && reloc==1?2:semantic && strong>=2 && score>=.88?3:
      score>=.78 && strong>=2?4:score>=.55?5:0;
    count=s.count;
  }
  b[0]=unit(score*(.55+.45*unit(b[15]))*(b[16]<=2?1:b[16]==3?.98:.92));
  b[1]=identity;
  b[2]=count;
  __builtin_memcpy(b+3,reasons,count*8);
}
} // namespace

extern "C" HEX_WASM_EXPORT("hex_auto_knowledge")
int32_t hex_auto_knowledge(double* data,U bytes,U stage,U n,U words,U ids) {
  const auto addr=reinterpret_cast<uintptr_t>(data);
  if(!addr || (addr&7) || bytes>8u*1024u*1024u || n>200000 || words>2000000 || ids>2000000 || stage>6) return -1;
#if defined(HEX_UNIFIED_WASM)
  const auto* arena=hex::runtime::shared_scratch_arena();
  const auto base=reinterpret_cast<uintptr_t>(arena->base());
  if(addr<base || bytes>arena->used() || addr-base>arena->used()-bytes) return -1;
#elif defined(__wasm__)
  if(uint64_t(addr)+bytes>uint64_t(__builtin_wasm_memory_size(0))*65536u) return -1;
#endif
  // REG-RECOGNITION-PLAN (#5447). Invalid primitive budgets use
  // defaults. Preserve fractional knowledge coverage and the JS loop's
  // i < limit semantics (1.5 allows two requests).
  if(stage==4) {
    if(bytes!=64 || n || words || ids) return -1;
    const double cap=__builtin_isfinite(data[0])?minimum(500000,maximum(1000,data[0])):350000;
    const double limit=__builtin_isfinite(data[1])?minimum(2048,maximum(0,data[1])):512;
    data[0]=minimum(data[2],cap);
    data[1]=minimum(data[0],limit);
    data[3]=data[0]==data[2];
    data[4]=data[1]==data[0];
    return 0;
  }
  if(stage==5) {
    if(n>2048 || words!=n || ids || bytes!=64+4*n) return -1;
    const auto* hits=reinterpret_cast<const U*>(data+8);
    U matches=0, ambiguous=0;
    for(U i=0;i<n;++i) {
      if(hits[i]&1) ++matches;
      else if(hits[i]&6) ++ambiguous;
    }
    data[0]=matches;
    data[1]=ambiguous;
    return 0;
  }
  const U width=stage==0 || stage==6?4:stage==1?22:stage==2?5:8;
  if(bytes!=8*(8+width*n)+4*(words+ids)) return -1;
  auto* rows=data+8;
  if(!stage || stage==6) {
    // Stage 6 carries totals across memory-store pages. Even a full
    // weak page loses to the first strong hit on a later page.
    double strong=stage?data[4]:0,weak=stage?data[5]:0;
    for(U i=0;i<n;++i) {
      auto* r=rows+4*i;
      if(equal(data[1],r[1]) || equal(data[2],r[2]) || equal(data[3],r[3])) r[0]=2,++strong;
      else if(similarity(data[0],r[0])>=.7) r[0]=1,++weak;
      else r[0]=0;
      if(stage && (r[0]==2 ? strong>data[6] : strong || weak>data[6])) r[0]=0;
    }
    data[0]=strong?2:1;
    data[1]=strong?strong:weak;
    if(stage) {
      data[2]=data[1]>data[6];
      data[4]=strong;
      data[5]=weak;
    }
  } else if(stage==1) {
    if(!n) return -1;
    const U* stream=reinterpret_cast<U*>(rows+22*n);
    const U* end=stream+words;
    auto* marks=const_cast<U*>(end);
    __builtin_memset(marks,0,ids*4);
    Fingerprint source{};
    for(U i=0;i<n;++i) {
      Fingerprint x{};
      x.r=rows+i*22;
      if(!x.parse(stream,end)) return -1;
      for(const auto& bag:x.inputs) for(U j=0;j<bag.n;++j) if(bag.ids[j]>=ids) return -1;
      if(!i) source=x;
      else {
        compare(source,x,marks);
        x.r[21]=x.r[1] && x.r[0]>=.58;
      }
    }
    if(stream!=end) return -1;
  } else if(stage==2) {
    U top[5];
    U used=0;
    for(U i=0;i<n;++i) {
      U j=used;
      auto* r=rows+i*5;
      while(j) {
        auto* prev=rows+top[j-1]*5;
        if(r[0]<prev[0] || (r[0]==prev[0] && !(r[1]>prev[1]))) break;
        if(j<5) top[j]=top[j-1];
        --j;
      }
      if(j<5) top[j]=i;
      if(used<5) ++used;
    }
    const double window=data[1]>=0 && __builtin_isfinite(data[1])?data[1]:.045;
    const bool truncated=data[2] || n>5;
    auto* best=used?rows+top[0]*5:nullptr;
    const bool ambiguous=truncated || (used>1 && best[0]-rows[top[1]*5]<window);
    data[0]=best && !ambiguous && best[0]>=data[0] && best[2]>=1 && best[2]<=4;
    data[1]=ambiguous;data[2]=truncated;data[3]=used;data[4]=best && best[3]<=2;
    for(U i=0;i<used;++i) rows[i*5+4]=top[i];
  } else {
    for(U i=0;i<n;++i) {
      auto* r=rows+i*8;
      if((r[0] && r[0]!=data[0]) || (r[1] && r[1]!=data[1])) continue;
      if(equal(data[2],r[2]) || equal(data[3],r[3]) ||
         (r[1] && equal(data[4],r[4]) && (!r[5] || !data[5] || r[5]==data[5])) ||
         (!r[2] && !r[3] && !r[4] && equal(data[6],r[6]) && equal(data[7],r[7]))) return 1;
    }
  }
  return 0;
}
