#include "auto_rank_words.hpp"
#include "auto_math.hpp"
#if defined(HEX_UNIFIED_WASM)
namespace hex::runtime { Arena* shared_scratch_arena(); }
#endif

namespace hex::preset { bool vendor_conflict(uint32_t,uint32_t); }
namespace {
using namespace hex::preset;
using A=uint64_t;
bool valid(uint8_t* block,U bytes) {
  const auto p=reinterpret_cast<uintptr_t>(block);
  if(!p || (p&7) || bytes>8u*1024u*1024u) return false;
#if defined(HEX_UNIFIED_WASM)
  auto* a=hex::runtime::shared_scratch_arena();
  const auto base=reinterpret_cast<uintptr_t>(a->base());
  return p>=base && bytes<=a->used() && p-base<=a->used()-bytes;
#elif defined(__wasm__)
  return A(p)+bytes<=A(__builtin_wasm_memory_size(0))*65536u;
#else
  return true;
#endif
}
double clamp(double v,double lo,double hi) { return v<lo?lo:v>hi?hi:v; }

// namesBehaviour in evidence.js. Match on UTF-16 and keep stripping of tags
// distinct from the original printf and asset checks.
enum Check : U { Asset,Path,Tag,Diagnostic,MathSign,Assertion,Source,Url,Code,Regex,
                 Signature,Qt,Objc,Format,Japanese,Chat,End,Hira,Index,Identifier,Checks };
struct Rule { Text body; bool ci=false; };
constexpr Rule rules[]={
  {lit(uR"(^[\w./\\%+-]+\.[a-zA-Z][a-zA-Z0-9]{1,7}$)")},
  {lit(uR"(^(?:/|\.\.?/|[\w.%+-]+/[\w.%+-]+/)[\w./\\%+-]*$)")},
  {lit(uR"(^\s*(?:\[[^\]]{1,40}\]|<[^>]{1,40}>)\s*[:\-]?\s*)")},
  {lit(uR"(^(?:error|warning|warn|assert|assertion|fatal|debug|info|trace|log|err|crit|critical|panic|exception|undefined|invalid|failed|cannot|unable)\b)"),true},
  {lit(u"[×÷]")},
  {lit(uR"(\bassertion\s+failed\b)"),true},
  {lit(uR"(\b[\w./\\-]+\.(?:c|cc|cpp|cxx|h|hh|hpp|hxx|m|mm|swift|java|kt|cs|js|mjs|ts|py|rs|go|lua|rb|php):\d+\b)"),true},
  {lit(uR"(https?://)"),true},
  {lit(u"(?:->|::|=)")},
  {lit(uR"(^/(?:\\.|[^/\\\r\n])+/[gimsuyvd]*$)")},
  {lit(uR"(^(?:(?:virtual|static|inline|const|constexpr|extern|unsigned|signed|volatile|override)\s+)*(?:void|bool|char|short|int|long|float|double|size_t|u?int(?:8|16|32|64)_t|auto|[A-Z]\w*(?:<[^>]+>)?)\s*[*&]?\s*[A-Za-z_~]\w*\s*\([^)]*\)(?:\s*(?:const|noexcept|override|final))*\s*;?$)")},
  {lit(uR"(^(?:[12][A-Za-z_]\w*\([^)]*\)|(?:SIGNAL|SLOT)\s*\(.+\))$)")},
  {lit(uR"(^(?:_+\d+)?[-+]\[[A-Za-z_]\w*(?:\([^)]*\))?\s+[A-Za-z0-9_:]+\](?:_block_invoke\w*)?$)")},
  {lit(uR"((?<!%)%(?:[1-9]\d*\$)?[-+#0]*(?:\*|\d+)?(?:\.(?:\*|\d+))?(?:(?:hh|ll|[hlztjL])?[diuoxXfFeEgGsc]|@)(?![A-Za-z0-9_]))")},
  {lit(u"[ぁ-んァ-ヶ一-龥]")},
  {lit(uR"((?:ますか|ませんか|でしょうか|ください|ですよ|だよ|いるよ|ないよ|見つかりません|できません|ありません|上がりません|足りません|足りないよ|ませんでした|でした|です|ます)(?:[。！!？?]|（[^）]{1,40}）|\([^)]{1,40}\))*$)")},
  {lit(u"[？?！!]$")},{lit(u"[ぁ-ん]{2,}")},
  {lit(uR"(^[A-Za-z_][\w.]*\[[^\]]+\]$)")},
  {lit(uR"(^[A-Za-z0-9_.:/$+%-]+$)")}
};
static_assert(sizeof(rules)/sizeof(*rules)==Checks);
struct Behaviour {
  Patterns vm;
  Re re[Checks];
  bool init(Memory& mem) {
    vm={{},mem.take<Inst>(4096),4096,0,false};
    if(!vm.ins) return false;
    for(U i=0;i<Checks;++i) {
      vm.dict=rules[i].body;
      re[i]=vm.compile(0,vm.dict.n,rules[i].ci);
      if(vm.failed) return false;
    }
    return true;
  }
  Span search(Check i,Text text) {
    vm.dict=rules[i].body;
    return vm.search(re[i],text);
  }
  bool test(Check i,Text text) { return search(i,text).start!=none; }
  bool accepts(Text text) {
    const auto s=trim(text);
    if(!s.n || test(Asset,s) || test(Path,s)) return false;
    auto t=s;
    while(t.n) {
      auto tag=search(Tag,t);
      if(tag.start==none) break;
      t=t.slice(tag.end);
    }
    t=trim(t);
    if(!t.n || (test(Diagnostic,t) && !test(MathSign,t))) return false;
    for(U i=Assertion;i<=Regex;++i) if(test(Check(i),t)) return false;
    if((find(t,lit(u"("))!=none && (test(Signature,t) || test(Qt,t))) || test(Objc,t)) return false;
    if(test(Japanese,t) && !test(MathSign,t) && !test(Format,t) &&
       (test(Chat,t) || (test(End,t) && test(Hira,t)) || find(t,lit(u"\n"))!=none)) return false;
    return test(Format,s) || (!test(Index,s) && !test(Identifier,s));
  }
};
struct Label {
  double users,score,lr;
  U length,id,type,selected;
};
} // namespace

extern "C" HEX_WASM_EXPORT("hex_auto_function_labels")
int32_t hex_auto_function_labels(uint8_t* block,U bytes,U n,U goal,U vendor,double total,U role) {
  const bool grouped=n>>31;
  n&=0x7fffffffu;
  if(!valid(block,bytes) || n>100000 || bytes%2) return -1;
  Memory mem{block,bytes};
  auto* rows=mem.take<Label>(n);
  if(!rows || mem.left<65540+n) return -1;
  // Keep scratch separate from the wire data, including on unaligned labels.
  const U width=mem.left-65540-n;
  Memory work{mem.p+width,65540+n};
  mem.left=width;
  auto* seen=work.take<uint8_t>(n);
  Behaviour filter{};
  if(!seen || !filter.init(work)) return -1;
  __builtin_memset(seen,0,n);
  // REG-FN-MERGE. Compile the filter once per packet, retaining
  // independent first-text sets and four strongest labels per function.
  const bool eligible=total>=50 && total<=9007199254740991. && total==__builtin_floor(total);
  bool active=role && !vendor_conflict(goal,vendor) && eligible;
  U best[4],used=0,selected=0;
  auto finish=[&] {
    for(U j=0;j<used;++j) rows[best[j]].selected=j+1;
    selected+=used;
    used=0;
  };
  for(U i=0;i<n;++i) {
    auto& row=rows[i];
    const auto* str=mem.take<C>(row.length);
    if(!str || row.length>65535 || row.id>=n) return -1;
    if(grouped) {
      if(!i && !row.selected) return -1;
      if(row.selected) {
        if(!(row.selected&1) || row.selected>63) return -1;
        finish();
        active=(row.selected&2) && !vendor_conflict(goal,row.selected>>2) && eligible;
      }
    }
    row.selected=0;
    if(!active || row.users<=0 || seen[row.id]) continue;
    seen[row.id]=1;
    if((row.users!=1 && row.users!=2) || !__builtin_isfinite(row.score) || row.score<0.9 ||
       row.type==2 || (row.type==1 && !filter.accepts({str,row.length}))) continue;
    row.lr=clamp((total/row.users)*0.25,1,1e5);
    U j=used;
    while(j && rows[best[j-1]].lr<row.lr) {
      if(j<4) best[j]=best[j-1];
      --j;
    }
    if(j<4) best[j]=i;
    if(used<4) ++used;
  }
  if(filter.vm.failed) return -1;
  finish();
  return selected;
}

namespace {
enum Stage : U { Reasons,Seeds,Frontier,Admission,Edges,Expanded,Verify,Relay,Anchors,Shapes,Strengths,Location,Ranked,Thin,Local,Merge,MergeLabels,Owners,CallerVisits,CallerEvidence,TextFocus };
struct Row {
  double f[16];
  double& operator[](U i) { return f[i]; }
};
template<class Less>
void sorted(U* order,U* tmp,U n,Less less) {
  for(U width=1;width<n;width*=2) {
    for(U a=0;a<n;a+=2*width) {
      U mid=a+width,end=mid+width;
      if(mid>n) mid=n;
      if(end>n) end=n;
      U l=a,r=mid;
      for(U i=a;i<end;++i) {
        const bool right=l==mid || (r<end && less(order[r],order[l]));
        tmp[i]=right?order[r++]:order[l++];
      }
    }
    __builtin_memcpy(order,tmp,n*4);
  }
}
bool valid_count(double v,U n) { return v>=0 && v<=n && v==__builtin_floor(v); }
double positive(double v,double fallback) { return v && !__builtin_isnan(v)?v:fallback; }
double strength(double kind,double value) {
  const double score=value>0 && __builtin_isfinite(value)?value:0.2;
  return kind==0?clamp(positive(value,0.7),0.4,1):
         kind==1?clamp(score/(score+0.85),0.12,0.98):
         clamp(value/(value+40),0.25,0.92);
}
} // namespace

// The first row holds per-request parameters. The final column of every
// returned row is a 1-based reference into the original input (zero = skip).
extern "C" HEX_WASM_EXPORT("hex_auto_function")
int32_t hex_auto_function(uint8_t* block,U bytes,U stage,U count,U tail) {
  if(!valid(block,bytes) || (stage!=MergeLabels && count>64000) || tail>1000000 ||
     stage>TextFocus) return -1;
  // REG-CALLER-VISITS (tests/wasm-auto-rank.test.mjs). The packet holds
  // dense address IDs. With six seeds, [5,6,7,6,0] must request stats
  // for positions 1,2,3. Either edge to 6 could turn out to be a writer.
  if(stage==CallerVisits || stage==CallerEvidence) {
    if(bytes!=4*count) return -1;
    auto* ids=reinterpret_cast<U*>(block);
    if(stage==CallerEvidence) {
      // Prior observations of the same code, after the edge site read.
      for(U i=0;i<count;++i) if(ids[i]==tail) return 0;
      return 1;
    }
    U next=tail,used=0;
    for(U i=0;i<count;++i) {
      const U id=ids[i];
      if(id>next) return -1;
      if(id==next) ++next;
      if(id>=tail) ids[used++]=i;
    }
    return used;
  }
  // REG-TEXT-FOCUS (tests/pinpoint-text-focus.test.mjs). A text that only
  // one function uses names it only if the function has few others. EasyRPG's
  // settings constructor uses 82 texts, 5 about experience, and was the
  // "likely" level and damage code. If texts are all that ties a function to
  // the goal, a quarter of its distinct texts must be about the goal. Each ID
  // is dense in order of first use, with bit 0 set for a text about the goal.
  // tail is the evidence mask. Any other identifying evidence exempts it: the
  // field, formula, name, selector, class, crypto constant or value shape.
  if(stage==TextFocus) {
    constexpr U independent=1|16|32|64|2048|4096|8192|16384|32768;
    if(!count || bytes!=4*count || tail>65535) return -1;
    const auto* ids=reinterpret_cast<const U*>(block);
    U texts=0,named=0;
    for(U i=0;i<count;++i) {
      const U id=ids[i]>>1;
      if(id>texts) return -1;
      if(id==texts) { ++texts;named+=ids[i]&1; }
    }
    return !(tail&independent) && named && named*4<texts;
  }
  // REG-FN-MERGE (tests/wasm-auto-rank.test.mjs). A second ranked row
  // can add "B" to ["A","A"]. Leave that original array intact and
  // return positions of first unseen texts from the incoming row only.
  if(stage==MergeLabels) {
    if(count>tail || bytes!=8*tail) return -1;
    auto* ids=reinterpret_cast<U*>(block);
    auto* seen=ids+tail;
    __builtin_memset(seen,0,4*tail);
    U used=0;
    for(U i=0;i<tail;++i) {
      const U id=ids[i];
      if(id==0xffffffffu && i>=count) continue;
      if(id>=tail) return -1;
      if(!seen[id] && i>=count) ids[used++]=i-count;
      seen[id]=1;
    }
    return used;
  }
  if(bytes!=(count+1)*sizeof(Row)+8*(count+tail)) return -1;
  auto& h=*reinterpret_cast<Row*>(block);
  auto* data=reinterpret_cast<Row*>(block+sizeof(Row));
  auto* extra=reinterpret_cast<const double*>(data+count);
  auto* order=reinterpret_cast<U*>(block+bytes-8*count);
  for(U i=0;i<count;++i) { order[i]=i;data[i][15]=0; }
  U used=0;
  auto keep=[&](U index) { data[used++][15]=index+1; };
  using hex::auto_math::log;
  if(stage==Merge) {
    // Rank, shape and RTTI are supplied in encounter order. Upstream
    // Shapes and hex_auto_rank_methods emit unique keys within their lane.
    __builtin_memset(order,0,count*8);
    h[0]=count;
    for(U i=0;i<count;++i) {
      auto& r=data[i];
      if(!valid_count(r[0],count-1) || !valid_count(r[1],2)) return -1;
      U& first=order[static_cast<U>(r[0])];
      if(!first) first=i+1;
      else if(!r[1] && h[0]>i) h[0]=i;
      r[3]=first-1;
      r[4]=!r[1]?0:strength(r[1]-1,r[2]);
      // A repeated owner must observe the previous insertion.
      U& seen=order[count+static_cast<U>(r[0])];
      r[5]=r[1]==2 && seen;
      if(r[1]==2) seen=1;
      keep(i);
    }
  } else if(stage==Owners) {
    // A prior RTTI owner is replaced in place, even if an earlier
    // selector names the same class. Otherwise keep one per class.
    U at=0;
    for(U i=0;i<count;++i) {
      auto& r=data[i];
      if(!valid_count(r[0],(tail-at)/3)) return -1;
      bool same=false;
      r[2]=-1;
      for(U j=0;j<r[0];++j,at+=3) {
        if(extra[at]==r[1]) same=true;
        if(extra[at+1] && r[2]<0) r[2]=extra[at+2];
      }
      if(r[2]>=0 || !same) keep(i);
    }
    if(at!=tail) return -1;
  } else if(stage==Thin) {
    for(U i=0;i<count && used<3;++i)
      if(!data[i][0] && !(data[i][1]>512) && data[i][2]<=4) keep(i);
  } else if(stage==Local) {
    if(count>3072) return -1;
    auto* best=order+count;
    __builtin_memset(best,0,count*4);
    U unique=0;
    for(U i=0;i<count;++i) {
      auto& r=data[i];
      // C9-005 (tests/wasm-auto-rank.test.mjs). A zero size gives
      // log(0) and a negative size gives NaN. Validate both log inputs
      // and the split addresses before forming the locality sort key.
      if(!valid_count(r[0],count-1) || !__builtin_isfinite(r[1]) || r[1]<=0 ||
         !valid_count(r[2],0xffffffffu)) return -1;
      for(U j=3;j<=6;++j) if(!valid_count(r[j],0xffffffffu)) return -1;
      r[4]=__builtin_fabs((r[3]-r[5])*4294967296.+r[4]-r[6])/1024;
      const double ln2=log(2);
      r[5]=(log(r[1])/ln2)*(1+log(1+r[2])/ln2)*(1/(1+r[4]/128));
      r[6]=clamp(r[5]/(r[5]+40),0.25,0.92);
      r[7]=__builtin_floor(r[4]+0.5);
      U& id=best[static_cast<U>(r[0])];
      if(!id) id=++unique;
      else if(data[order[id-1]][5]>=r[5]) continue;
      order[id-1]=i;
    }
    sorted(order,best,unique,[&](U i,U j) { return data[i][5]>data[j][5]; });
    for(U i=0;i<unique && used<4;++i) keep(order[i]);
  } else if(stage==Location || stage==Ranked) {
    if(!valid_count(h[0],32767)) return -1;
    for(U i=0;i<count;++i) {
      if(!valid_count(data[i][0],15)) return -1;
      if(stage==Location) {
        // REG-LIBRARY-STATE (tests/rust-v0-goal-names.test.mjs). A value inside
        // ossl_quic_handle_frames was the "likely" login state (x28@1640).
        // A recognized library (6) can implement a goal. The value it stores
        // is its own. Low-confidence matches (6|8) still seed locations.
        // #10244: runtime searches may explicitly target a library's
        // own state (wasm-auto-rank.test.mjs).
        constexpr U runtime_goal=16384, library=6;
        if((data[i][0]!=library || (static_cast<U>(h[0])&runtime_goal)) && !vendor_conflict(h[0],data[i][0])) keep(i);
        if(used==8) break;
      } else {
        if(i==60) break;
        if(data[i][0]) keep(i);
      }
    }
  } else if(stage==Reasons) {
    bool numeric=false;
    double group=-1;
    for(U i=0;i<count;++i) {
      auto& r=data[i];
      if(!valid_count(r[0],14)) return -1;
      constexpr U evidence[]={0,1,2,3,4,3,4,5,6,7,8,10,11,12,13};
      if(h[2] && group!=r[4]) { group=r[4]; numeric=false; }
      U code=evidence[static_cast<U>(r[0])];
      if(!code || (code==5 && numeric)) continue;
      if(code==5) numeric=true;
      r[2]=code==8 && (h[2]?r[5]:h[1])?9:code;
      r[3]=code==8?1:clamp(__builtin_fabs(r[1])/25,0.2,1);
      keep(i);
    }
    h[0]=__builtin_isnan(h[0])?h[0]:h[0]<50?50:h[0];
  } else if(stage==Verify) {
    bool rival=false;
    for(U i=0;i<count;++i) {
      auto& r=data[i];
      if(r[0]) continue;
      if(i && !r[1] && r[2]+log(4000)>=h[0]-log(20)) rival=true;
      if(used<h[1]) keep(i);
    }
    if(h[2] && !rival) return 0;
  } else if(stage==Relay) {
    for(U i=0;i<count;++i) {
      auto& r=data[i];
      if(!valid_count(r[0],65535)) return -1;
      U bits=r[0];
      const bool strong_write=bits&7,write=bits&15,covered=r[1] && r[2];
      const bool writes=r[3] || (covered && (r[4]>0 || r[5]>0));
      const bool none=covered && r[6]>0 && !r[4] && !r[5];
      r[10]=(r[7] || (bits&384)) && !write && !(bits&112) && (r[8]>0 || (none && h[0]));
      r[11]=r[10] && !(bits&512);
      r[12]=r[9]>=1 && !(bits&1024) && (write || (writes && h[0]))?(strong_write?5:write?2.8:2.6):0;
      r[13]=strong_write;
      if(r[10] || r[12]) keep(i);
    }
  } else if(stage==Anchors) {
    if(count<=4) for(U i=0;i<count && used<3;++i) {
      if(!valid_count(data[i][1],65535)) return -1;
      if(data[i][0] && (static_cast<U>(data[i][1])&(32|64|2048|4096))) keep(i);
    }
  } else if(stage==Shapes) {
    for(U i=0;i<count;++i) {
      auto& r=data[i];
      U j=0;
      for(;j<used;++j) if(data[order[j]][0]==r[0]) break;
      if(j<used) {
        auto& prior=data[order[j]];
        ++prior[3];
        if(r[1]>prior[2]) { prior[2]=r[1];prior[4]=i; }
      } else if(used<12) {
        r[2]=r[1];r[3]=1;r[4]=i;
        order[used]=i;
        keep(i);
      }
    }
  } else if(stage==Strengths) {
    for(U i=0;i<count;++i) {
      auto& r=data[i];
      r[2]=strength(r[0],r[1]);
      keep(i);
    }
  } else if(stage==Seeds) {
    // Prefer any string evidence, retaining ranking order within each tier.
    h[0]=clamp(positive(h[0],4),1,4);
    h[1]=positive(h[1],64);
    if(h[1]<2) h[1]=2;
    h[2]=positive(h[2],h[1]*32);
    if(h[2]<16) h[2]=16;
    h[3]=16;
    U at=0;
    for(U i=0;i<count;++i) {
      auto& row=data[i];
      if(!valid_count(row[3],tail-at)) return -1;
      row[4]=row[1]>0 || row[2]>0;
      row[5]=0;
      for(U j=0;j<row[3];++j) {
        const double x=extra[at++];
        if(x>0) row[5]+=x;
      }
    }
    for(U k=0;k<2;++k) for(U i=0;i<count && used<6;++i) if((data[i][0]>0)==(k==0)) keep(i);
  } else if(stage==Admission) {
    for(U i=0;i<count;++i) if(!data[i][0] && !data[i][1]) keep(i);
  } else {
    for(U i=0;i<count;++i) {
      auto& r=data[i];
      if(!valid_count(r[0],0xffffffffu) || !valid_count(r[1],0xffffffffu)) return -1;
      r[6]=r[2]>0 || r[3]>0;
      r[7]=r[4]>=1 && r[4]<=3;
    }
    sorted(order,order+count,count,[&](U i,U j) {
      auto& a=data[i];auto& b=data[j];
      if(a[6]!=b[6]) return a[6]>b[6];
      if(stage==Expanded) return false;
      if(stage==Edges && a[7]!=b[7]) return a[7]>b[7];
      return a[0]!=b[0]?a[0]<b[0]:a[1]<b[1];
    });
    h[5]=0;
    // The last work array is now a set keyed by compact address ID.
    if(stage==Edges) {
      if(!valid_count(h[6],1000000)) return -1;
      __builtin_memset(order+count,0,count*4);
    }
    for(U i=0;i<count;++i) {
      auto& r=data[order[i]];
      if(stage==Edges) {
        // Compact only the current adjacency list, after stable priority sort.
        const double id=r[5]-h[6];
        if(!valid_count(id,count-1)) return -1;
        auto& seen=order[count+static_cast<U>(id)];
        if(seen) continue;
        seen=1;
        if(h[0]>=h[1]) { h[5]=1;break; }
        ++h[0];
        const bool proven=h[2] && r[7];
        const auto base=log(proven?2.8:1.85);
        const auto raw=clamp((proven?0.52:0.44)-(h[3]-1)*0.05,0.15,1);
        const auto cap=h[4]>0?h[4]*(proven?0.78:0.72)/base:0;
        r[8]=proven;
        r[9]=clamp(cap,0,raw);
        r[10]=base*r[9];
      }
      keep(order[i]);
    }
  }
  return used;
}

namespace {
// Linkage names from Objective-C, Itanium, Swift, MSVC and ordinary C.
Text library_root(Text name) {
  const auto s=trim(name);
  auto identifier=[](C c) { return upper(c)||lower(c)||c=='_'; };
  auto run=[&](U i) {
    if(!identifier(s[i])) return Text{};
    const U start=i;
    while(word(s[i])) ++i;
    return s.slice(start,i);
  };
  if(in(s[0],lit(u"-+")) && s[1]=='[' && identifier(s[2])) return run(2);
  if(s[0]=='?') {
    Text last{};
    U count=0;
    for(U i=1;i<s.n && !at(s,i,lit(u"@@"));) {
      if(s[i]=='@') { ++i;continue; }
      const U begin=i;
      while(i<s.n && s[i]!='@') ++i;
      last=s.slice(begin,i);
      ++count;
    }
    if(count>=2) return last;
  }
  U i=s[0]=='_'?1:0;
  bool nested=at(s,i,lit(u"_ZN")) || at(s,0,lit(u"_ZN"));
  if(nested || at(s,i,lit(u"$s"))) {
    i=nested?(s[1]=='_'?4:3):i+2;
    if(nested) while(in(s[i],lit(u"KVr"))) ++i;
    const U len=number(s,i);
    const auto root=run(i);
    if(len && root.n>=len) return root.slice(0,len);
  }
  const auto bare=strip(s);
  i=0;
  while(word(bare[i]) && bare[i]!='_') ++i;
  return bare.slice(0,i);
}
bool same_library(Text anchor,Text other) {
  if(!anchor.n || !other.n || (anchor.n<4 && anchor.n!=other.n)) return false;
  for(U i=0;i<anchor.n && i<other.n;++i)
    if(unicode::lowercase(anchor[i])!=unicode::lowercase(other[i])) return false;
  return true;
}
struct WindowRow { A addr;double size;U direction,id; };
struct LocalRow { double size,fallback;U direction,length,excluded,selected; };
} // namespace

// Return the interleaved +/-512 neighbors, already clipped to the 256KiB
// distance limit. Sort unsorted sources without mutating the symbol table.
extern "C" HEX_WASM_EXPORT("hex_auto_function_window")
int32_t hex_auto_function_window(uint8_t* block,U bytes,U n,A anchor) {
  if(!valid(block,bytes) || n>520000 || bytes!=16*n+1024*sizeof(WindowRow)) return -1;
  auto* starts=reinterpret_cast<const A*>(block);
  auto* ids=reinterpret_cast<U*>(block+8*n);
  auto* rows=reinterpret_cast<WindowRow*>(block+16*n);
  bool ordered=true;
  for(U i=0;i<n;++i) {
    if(i && starts[i]<starts[i-1]) ordered=false;
    ids[i]=i;
  }
  if(!ordered) sorted(ids,ids+n,n,[&](U i,U j) { return starts[i]<starts[j]; });
  U a=0,b=n,used=0;
  while(a<b) {
    const U mid=(a+b)/2;
    if(starts[ids[mid]]<anchor) a=mid+1;
    else b=mid;
  }
  // REG-FUNCTION-WINDOW-ABSENT: without a start at the anchor, ids[a] is
  // already its nearest neighbor above, not the anchor itself.
  const U above=a<n && starts[ids[a]]==anchor ? a : a-1;
  for(U d=1;d<=512;++d) for(U dir=0;dir<2;++dir) {
    const U i=dir?a-d:above+d;
    if(i>=n) continue;
    const A addr=starts[ids[i]];
    const A dist=addr>anchor?addr-anchor:anchor-addr;
    if(!dist || dist>262144) continue;
    rows[used++]={addr,i+1<n?double(starts[ids[i+1]]-addr):0,dir,ids[i]};
  }
  return used;
}

extern "C" HEX_WASM_EXPORT("hex_auto_function_local")
int32_t hex_auto_function_local(uint8_t* block,U bytes,U n,U name_length) {
  if(!valid(block,bytes) || n>1024) return -1;
  Memory mem{block,bytes};
  auto* rows=mem.take<LocalRow>(n);
  auto* name=mem.take<C>(name_length);
  if(!rows || !name) return -1;
  const auto root=library_root({name,name_length});
  U crossings[2]={};
  for(U i=0;i<n;++i) {
    auto& row=rows[i];
    const auto* symbol=mem.take<C>(row.length);
    if(!symbol || row.direction>1) return -1;
    row.selected=0;
    if(crossings[row.direction]>=2) continue;
    if(row.length) {
      if(!same_library(root,library_root({symbol,row.length}))) ++crossings[row.direction];
    } else if(!row.excluded) {
      if(!(row.size>0)) row.size=row.fallback;
      row.selected=row.size>=512;
    }
  }
  return 0;
}
