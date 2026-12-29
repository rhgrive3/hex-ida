#include "hex_abi.hpp"
#include "auto_rank_unicode.hpp"
#include "auto_math.hpp"

#if defined(HEX_UNIFIED_WASM)
namespace hex::runtime { Arena* shared_scratch_arena(); }
#endif

namespace {
using U=uint32_t;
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
struct VendorEvent { U kind,id,slot,length; };
struct VendorGroup { U count,direct,known,mode,matched,base,chosen,confidence; };
} // namespace

// Native names supply prefix and module events. IDs are dictionary identities,
// including the separate module fallback when no class matched directly.
extern "C" HEX_WASM_EXPORT("hex_auto_rank_vendors")
int32_t hex_auto_rank_vendors(uint8_t* block,U bytes,U events,U groups,U vendors) {
  if(!valid(block,bytes) || !vendors || vendors>1024 || events>400000 || groups>200000 ||
      bytes!=events*sizeof(VendorEvent)+groups*sizeof(VendorGroup)+vendors*4) return -1;
  auto* rows=reinterpret_cast<const VendorEvent*>(block);
  auto* group=reinterpret_cast<VendorGroup*>(block+events*sizeof(VendorEvent));
  auto* support=reinterpret_cast<U*>(group+groups);
  __builtin_memset(group,0,groups*sizeof(VendorGroup)+vendors*4);
  U direct=0;
  for(U i=0;i<events;++i) {
    const auto& e=rows[i];
    if(e.id>=vendors) return -1;
    if(e.kind==0) { direct=0;continue; }
    if(e.kind==7) { direct=e.id;support[e.id]+=2;continue; }
    if(e.kind==8) { ++support[e.id];continue; }
    if(e.slot>=groups || (e.kind!=11 && e.kind!=12)) return -1;
    auto& g=group[e.slot];
    ++g.count;
    g.mode=e.kind;
    g.base=e.length;
    if(e.kind==11) g.known=e.id;
    else g.matched=e.id;
    if(!g.direct && direct) g.direct=direct;
  }
  for(U i=0;i<groups;++i) {
    auto& g=group[i];
    if(g.mode==12) {
      g.chosen=g.direct?g.direct:g.count>=4?g.matched:0;
    } else {
      if(g.count>=3) {
        if(g.known && (g.base>2 || support[g.known]>=2)) g.chosen=g.known;
        else if(g.base>=3 || g.known) g.chosen=g.direct;
      }
      if(!g.chosen && g.count>=10 && g.base<=4) g.confidence=1;
    }
    if(g.chosen) g.confidence=2;
  }
  return 0;
}

namespace {
enum Goal : U { Numeric=1,Store=2,Compare=4,Crypto=8,Game=16,Ads=32,Purchase=64,Program=128,NoVendorConflicts=256,
  // A typed request (REG-QUERY-RANK, tests/wasm-query-rank.test.mjs).
  Asked=512,KeepTies=1024,Restores=2048,Semantic=4096,
  GraphicsGoal=8192,RuntimeGoal=16384,OwnCodeGoal=32768 };
enum Name : U { Stub=16,Peripheral=32,Context=64,NonValue=128 };
enum Vendor : U { System=1,Advertising=2,Security=3,Commerce=4,OtherConflict=5,Library=6,Graphics=7,Low=8 };
constexpr U none=UINT32_MAX;
bool conflicts(U goal,U v) {
  v&=7;
  if(!v || (goal&NoVendorConflicts)) return false;
  if(v==Graphics) return !(goal&(GraphicsGoal|Ads));
  if(v==Library) return (goal&Game) && !(goal&RuntimeGoal);
  if(v==System || (goal&Game)) return true;
  if(goal&Ads) return false;
  if((goal&Crypto) && v==Security) return false;
  if((goal&Purchase) && (v==Commerce || v==Advertising)) return false;
  return v==Advertising || v==OtherConflict;
}
// REG-OWN-CODE-FIRST (tests/goal-own-code.test.mjs). A known library may answer
// login or network, but only after the application's own code. The answer for
// "server communication" was PAG_AFURLSessionManager._session. A guess from a
// name prefix (Low) is not enough. Same rule as vendorYields() in vendors.js.
bool foreign(U goal,U v) {
  return conflicts(goal,v) || ((goal&OwnCodeGoal) && !(goal&RuntimeGoal) && v==Library);
}
double decay(U n) { return n==0?1:n==1?0.6:n==2?0.35:0; }
// The points of a field label: the most that text and a form may give together.
constexpr double kLabelPoints=55;
double rounded(double x) { return __builtin_floor(x+0.5); }
template<class Less>
void sort_indices(U* order,U* tmp,U n,Less less) {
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
struct Pick {
  A address,candidate;
  double score,diag;
  U owner,flags,vendor,leaf,offset,length,slot,primary_vendor;
};
static_assert(sizeof(Pick)==64);
enum Choice : U { Label,Symbol,Owner };
enum Presence : U { Existing=1,Shared=2,Primary=4,Conflict=8 };
bool compare_text(const Pick& a,const Pick& b,const uint16_t* text) {
  const U len=a.length<b.length?a.length:b.length;
  for(U i=0;i<len;++i) {
    U x=text[a.offset+i],y=text[b.offset+i];
    if(x!=y) return x<y;
  }
  return a.length<b.length;
}
bool better(const Pick& a,const Pick& b,const uint16_t* text,U mode,bool same) {
  if(mode!=Label) {
    if(same && mode==Owner && ((a.owner^b.owner)&Shared)) return !(a.owner&Shared);
    if((a.owner^b.owner)&Conflict) return !(a.owner&Conflict);
    if(!same || mode!=Owner) {
      if(!a.vendor!=!b.vendor) return !a.vendor;
    }
  }
  if(a.score!=b.score) return a.score>b.score;
  if(mode==Label && a.diag!=b.diag) return a.diag>b.diag;
  if(mode==Symbol) {
    if((a.flags^b.flags)&3) return (a.flags&3)>(b.flags&3);
    if((a.flags^b.flags)&12) return (a.flags&12)>(b.flags&12);
    if(a.leaf!=b.leaf) return a.leaf<b.leaf;
  } else if(mode==Owner) {
    if(same) return compare_text(a,b,text);
    if((a.owner^b.owner)&Shared) return !(a.owner&Shared);
  }
  if(a.length!=b.length) return a.length<b.length;
  if(mode!=Label) {
    if(compare_text(a,b,text)) return true;
    if(compare_text(b,a,text)) return false;
  }
  if(a.candidate!=b.candidate) return a.candidate<b.candidate;
  return a.address<b.address;
}
int32_t select_picks(U* meta,const U* order,U* tmp,U count,U mode,U goal,const Pick* rows,const U* owners) {
  const auto index=[&](U i){ return order?order[i]:i; };
  U kept=0;
  if(mode==Label) {
    if(goal&Program) {
      if(count<=1200) {
        for(U i=0;i<count;++i) tmp[kept++]=index(i);
      } else {
        for(U i=0;i<600;++i) tmp[kept++]=index(i);
        for(U i=0;i<600;++i) tmp[kept++]=index(600+((2*i+1)*(count-600))/1200);
      }
    }
  } else {
    U added=0;
    for(U i=0;i<count;++i) {
      const U owner=rows?rows[index(i)].owner:owners[i];
      if(!(owner&Existing) && ++added>400) continue;
      tmp[kept++]=index(i);
    }
  }
  meta[0]=count;
  meta[1]=kept;
  meta[2]=kept<count && (mode!=Label || (goal&Program));
  return 0;
}
} // namespace

// One identity slot per candidate, or per (address, exact UTF-16 label).
// Select aliases before applying the cap, and retain earlier evidence.
extern "C" HEX_WASM_EXPORT("hex_auto_rank_pick")
int32_t hex_auto_rank_pick(uint8_t* block,U bytes,U n,U mode,U goal) {
  if(!valid(block,bytes) || mode>Owner || !n || n>110000 || bytes<16+n*76 || (bytes&1)) return -1;
  auto* meta=reinterpret_cast<U*>(block);
  const U split=meta[3];
  if(split>=n) return -1;
  auto* rows=reinterpret_cast<Pick*>(block+16);
  auto* order=reinterpret_cast<U*>(rows+n);
  auto* tmp=order+n;
  auto* best=tmp+n;
  auto* text=reinterpret_cast<const uint16_t*>(best+n);
  const U chars=(bytes-16-76*n)/2;
  // REG-AUTO-ALIAS-SLOTS (tests/wasm-auto-rank.test.mjs). A label's
  // identity includes its spelling, while two symbols may resolve to
  // the same function. Stable order keeps the first duplicate label.
  if(goal&0x80000000u) {
    goal&=0x7fffffffu;
    for(U i=0;i<n;++i) order[i]=i;
    sort_indices(order,tmp,n,[&](U a,U b) {
      if(rows[a].candidate!=rows[b].candidate) return rows[a].candidate<rows[b].candidate;
      return mode==Label && rows[a].offset<rows[b].offset;
    });
    U slot=0;
    for(U i=0;i<n;++i) {
      auto& row=rows[order[i]];
      if(i) {
        const auto& prev=rows[order[i-1]];
        if(row.candidate!=prev.candidate || (mode==Label && row.offset!=prev.offset)) ++slot;
      }
      row.slot=slot;
    }
    meta[3]=0x414c4953;
  }
  U count=0;
  __builtin_memset(best,0xff,n*4);
  for(U i=0;i<n;++i) {
    auto& row=rows[i];
    if(row.slot>=n || !__builtin_isfinite(row.score) || !__builtin_isfinite(row.diag) ||
        (mode!=Label && (row.offset>chars || row.length>chars-row.offset))) return -1;
    if(mode!=Label) {
      const bool conflict=conflicts(goal,row.vendor);
      if(conflict) row.owner|=Conflict;
      if(mode==Owner) {
        if((row.owner&Shared) && (row.owner&Primary) && (conflict || conflicts(goal,row.primary_vendor))) continue;
        row.score*=(row.flags&(Peripheral|Context))?0.4:1;
        if(row.owner&Shared) row.score*=0.75;
      } else {
        const U role=row.flags&3,mutation=row.flags&12;
        const double role_weight=(row.flags&Stub)?0.2:role==0?0.4:role==2 && !conflict?1.6:1;
        const double multiplier=!conflict && role && (goal&Store)?(mutation==8?1.15:mutation==0?0.95:1):1;
        row.diag=25*row.score*role_weight*multiplier;
        row.score*=role_weight;
        row.score*=multiplier;
      }
    }
    auto& prev=best[row.slot];
    if(prev==none) { order[count++]=row.slot;prev=i; }
    else if(mode!=Label && better(row,rows[prev],text,mode,true)) prev=i;
  }
  for(U i=0;i<count;++i) order[i]=best[order[i]];
  // Two sorted runs without cross-run aliases. Consume only the prefix
  // which cannot be affected by unseen tails of either run.
  if(split) {
    if(count!=n) return -1;
    U l=0,r=split,consumed=0;
    while(l<split && r<n) {
      const bool right=better(rows[r],rows[l],text,mode,false);
      order[consumed++]=right?r++:l++;
    }
    meta[0]=consumed;meta[1]=l;meta[2]=r-split;
    return 0;
  }
  sort_indices(order,tmp,count,[&](U a,U b){return better(rows[a],rows[b],text,mode,false);});
  return select_picks(meta,order,tmp,count,mode,goal,rows,nullptr);
}

extern "C" HEX_WASM_EXPORT("hex_auto_rank_sample")
int32_t hex_auto_rank_sample(uint8_t* block,U bytes,U n,U mode,U goal) {
  if(!valid(block,bytes) || mode>Owner || !n || n>1000000 || bytes!=16+n*8) return -1;
  auto* meta=reinterpret_cast<U*>(block);
  return select_picks(meta,nullptr,meta+4+n,n,mode,goal,nullptr,meta+4);
}

namespace {
enum Status : U {
  Active=1,Strong=2,OnlyOwner=4,WeakShape=8,Scope=16,Getter=32,
  Tainted=64,Half=128,LinkedIn=256,LinkedOut=512,HasStats=1024,
  WeakName=2048,OwnerHit=4096,Tagged=8192,LowVendor=16384,PartialOwners=32768,SymbolScope=65536,Named=131072,ShapeOnly=262144,StubSymbol=524288,Yields=1048576
};
struct State {
  A address;
  double score,base;
  U flag,vendor;
  U labels[3],constants[3];
  // Half of the text points until Seeds. Then the points which only order the
  // list and must not count as confidence. `text` holds all of them: three
  // labels of 9, 5 and 1 points halve to 4, 2 and 0, which do not double back.
  uint16_t reduction,text;
  U hits;
};
struct Event { double x[12]; };
static_assert(sizeof(State)==64 && sizeof(Event)==96);
enum Stage : U { Evidence,Classify,Seeds,Expand,Scan,Body,Final,Ties,Reasons,Late,Bounded };
enum LateKind : U { SharedTimer,OwnTimer,PartialNumeric,VirtualUpdate,IncreaseShape };
enum EvidenceKind : U { Constant,Reference,NameHit,OwnerMatch,NetworkCall,StateKey,ValueForm };
U unique(U (&seen)[3],U id) {
  if(!id) return 3;
  for(U i=0;i<3;++i) {
    if(seen[i]==id) return 3;
    if(!seen[i]) { seen[i]=id;return i; }
  }
  return 3;
}
double add(State& c,double points) {
  c.flag|=Active;
  if(!points) return 0;
  c.score+=points;
  ++c.hits;
  return rounded(points);
}
double vote(State& c,double* x,U goal) {
  const U kind=x[1];
  // REG-NETWORK-CALL (tests/wasm-auto-rank.test.mjs): a verified edge
  // to _send should outrank the 25-point CDBufferLoadRequest name.
  if(kind==NetworkCall) return add(c,40);
  // REG-STATE-KEY-BEST (tests/state-key-rank.test.mjs): a saver bound to
  // "score", "best_score" and "score_max" has one role. Three keys must not
  // add up past the function that computes the score, so keep the maximum.
  // `base` holds these points until Seeds assigns it.
  // REG-STATE-KEY-SUBJECT (tests/state-key-rank.test.mjs): x[2] says that the
  // whole key is the goal's term. "bonus_level" is not the hero's level:
  // half a match moved a map loader above the functions that raise and drain
  // the level.
  // REG-MEMBER-ONCE (tests/member-label-rank.test.mjs): x[5] says that the
  // function reads the label itself. The screen that draws "score %d now" and
  // stores a field already has points for the text; paying for it again put it
  // (50+39) above the function that saves "score" (56). Pay the difference.
  const double text=c.text-(c.flag&Half?c.reduction:0);
  if(kind==StateKey) {
    const double again=x[5]?text:0;
    const double points=(x[2]?(x[3]<1?x[3]:1)*x[4]:0)-again, gain=points-c.base;
    if(!(gain>0)) return 0;
    c.base=points;
    x[7]=points;
    return add(c,gain);
  }
  // REG-MEMBER-FORM-AUTO (tests/member-shape.test.mjs): without text the same
  // functions change "a value" for every purpose. Naming them under coins, HP
  // and level alike would be wrong at least twice, so the unasked overview
  // only strengthens functions which something else ties to the purpose. x[2]:
  // the form is called by code that names the purpose, which is such a tie.
  if(kind==ValueForm) {
    // A typed request names one quantity, so there a form may stand alone.
    if(!(c.flag&Active) && !x[2] && !(goal&Asked)) return 0;
    // REG-MEMBER-FORM-TEXT (tests/member-shape.test.mjs): the word "score" in a
    // function also chose its place among the forms. A result screen got 32 for
    // the text and 47 for the form, and passed the function that saves "score"
    // (56). A form with a text cannot say more than a label.
    const double room=kLabelPoints-text, points=x[4]<room?x[4]:room;
    if(!(points>0)) return 0;
    x[7]=points;
    // REG-VALUE-FORM-SEEDS (tests/wasm-query-rank.test.mjs): like a saved key, a
    // form says nothing about the callers. 47-point forms without a text took
    // the 40 seeds from functions that show the words of the request.
    c.base+=points;
    return add(c,points);
  }
  if(kind==Constant) {
    U nth=unique(c.constants,x[2]);
    return add(c,nth==0?32:nth==1?16:nth==2?8:0);
  }
  if(kind==Reference) {
    if(x[3]>=0.8) c.flag|=Strong;
    U nth=unique(c.labels,x[2]);
    double points=20*x[4]*decay(nth);
    double shown=add(c,points);
    x[6]=rounded(shown*0.5);
    c.reduction+=static_cast<U>(shown-x[6]);
    c.text+=static_cast<U>(shown);
    x[7]=points!=0;
    return shown;
  }
  double points;
  if(kind==NameHit) {
    c.score-=c.reduction;
    c.flag|=Half;
    if(!(U(x[2])&3)) c.flag|=WeakName;
    points=x[4];
  } else {
    c.flag|=OwnerHit;
    points=18*x[4];
  }
  x[7]=points!=0;
  const auto shown=add(c,points);
  if(shown>=18) c.flag|=Strong|Named;
  return shown;
}
// Observations which cannot say what a value means. They come after the graph,
// so that they never select or strengthen a neighbour.
double late(State& c,const double* x) {
  const U kind=x[1];
  // REG-COUNTDOWN-SHARED (tests/state-key-rank.test.mjs): every animation owns
  // a private timer, but few functions run down one the whole program shares.
  if(kind==SharedTimer) {
    const double share=48/(x[2]>1?x[2]:1);
    return add(c,share>12?share:12);
  }
  if(kind==OwnTimer) return (c.flag&Active)?add(c,8):0;
  if(kind==IncreaseShape) {
    if(c.flag&(WeakShape|Tainted)) return 0;
    // #10244 (wasm-query-rank): the weak shape supplement must not turn
    // a scored value-form match into a structural-only lead or score it twice.
    if((c.flag&Active) && c.score>0) return 0;
    c.flag|=ShapeOnly;
    return add(c,x[2]?8:4);
  }
  // x[2]: the whole window was read and returns. A product with a sum, or with
  // a quotient, is a computation; one of them alone also occurs in indexing.
  if(kind==PartialNumeric && !(x[2] && (x[3] || x[4]))) return 0;
  c.reduction+=12;
  return add(c,12);
}
// Vendor events are sent in priority order. A shared-only ownership
// inference requires every owner to have an attribution.
void classify(State& c,double* x,U goal) {
  const U features=x[1],owner=x[2],vendor=x[3],kind=x[5];
  if((features|owner)&Peripheral) c.flag|=Scope;
  if(features&Peripheral) c.flag|=SymbolScope;
  if((c.flag&(Scope|WeakName)) || (features&(NonValue|Stub))) c.flag|=WeakShape;
  if(features&Stub) c.flag|=StubSymbol;
  if(!(features&12)) c.flag|=Getter;
  if(kind==2 && !vendor) c.flag|=PartialOwners;
  if(kind==2 && (c.flag&PartialOwners)) {
    if(c.flag&OnlyOwner) {
      c.flag&=~(Tainted|Yields|LowVendor|OnlyOwner);
      c.vendor=0;
    }
  } else if(!c.vendor && vendor) {
    c.vendor=x[4];
    if(conflicts(goal,vendor)) c.flag|=Tainted;
    else if(foreign(goal,vendor)) c.flag|=Yields;
    if(vendor&Low) c.flag|=LowVendor;
    if(kind==2) c.flag|=OnlyOwner;
  }
  x[6]=0;
  if(kind==4 && (c.flag&Active) && !(c.flag&Tagged)) {
    c.flag|=Tagged;
    x[7]=c.vendor;
    if(c.flag&Tainted) x[6]=add(c,(c.flag&LowVendor)?-34*0.45:-34);
    // A library that may still be the answer keeps a quarter of its points, so
    // that it is listed when the application has nothing.
    else if((c.flag&Yields) && c.score>0) x[6]=add(c,c.score*0.75<34?-c.score*0.75:-34);
  }
}
void expand(State& src,State& dst,double* x) {
  const bool outgoing=x[2];
  const U flag=outgoing?LinkedOut:LinkedIn;
  const double m=x[3], w=(src.flag&Scope)?0.25:1;
  const double other=(dst.flag&((dst.flag&Active)?Scope:SymbolScope))?0.25:1;
  x[8]=x[5]=x[6]=0;
  if(src.address==dst.address || (src.flag&Tainted)) return;
  if(m && !(dst.flag&Tainted)) {
    U nth=outgoing?src.labels[0]++:src.labels[1]++;
    const double points=(outgoing?12:10)*m*decay(nth)*other*w;
    x[8]=add(src,points);
    x[6]=points!=0;
  }
  if(src.base>=9 && !(dst.flag&flag)) {
    dst.flag|=flag;
    const double scale=src.base>=20?1:src.base/20;
    x[5]=add(dst,8*scale*w*other);
  }
}
void body(State& c,double* x,U goal) {
  const double calls=x[1],total=x[2],numeric=x[3],store=x[4],cmp=x[5];
  double factor=(c.flag&WeakShape)?0.25:1;
  if((c.flag&(Tainted|StubSymbol)) && !(c.flag&LowVendor)) factor*=0.5;
  x[6]=calls>=3?add(c,factor*((c.flag&Getter) || !(c.flag&Strong)?2:5)):0;
  x[7]=x[8]=x[9]=x[10]=0;
  if(!total) return;
  c.flag|=HasStats;
  if((goal&Numeric) && numeric>0) x[7]=add(c,factor*(numeric>=3?12:4*numeric));
  if((goal&Store) && store>0) x[8]=add(c,factor*8);
  if((goal&Compare) && cmp>0) x[9]=add(c,factor*6);
  if(total>1500) x[10]=add(c,-6);
}
} // namespace

// A state snapshot belongs to one goal and crosses a batch boundary only as
// copied data. No callback to obtain graph/IR facts runs with borrowed memory.
extern "C" HEX_WASM_EXPORT("hex_auto_rank_score")
int32_t hex_auto_rank_score(uint8_t* block,U bytes,U n,U count,U stage,U goal,U limit) {
  const bool compact=stage&256;
  stage&=~256u;
  if(!valid(block,bytes) || n>110000 || count>85000 || stage>Bounded || stage==Reasons ||
      bytes!=n*72+count*96+8 || limit>110000) return -1;
  auto* header=reinterpret_cast<U*>(block);
  header[0]=header[1]=0;
  auto* rows=reinterpret_cast<State*>(block+8);
  auto* events=reinterpret_cast<Event*>(rows+n);
  auto* order=reinterpret_cast<U*>(events+count);
  U* tmp=order+n;
  U used=0;
  for(U i=0;i<n;++i) if(!__builtin_isfinite(rows[i].score) || !__builtin_isfinite(rows[i].base)) return -1;
  U emitted=0;
  for(U i=0;i<count;++i) {
    auto* x=events[i].x;
    for(U j=0;j<6;++j) if(!__builtin_isfinite(x[j]) || x[j]<0 || x[j]>4294967295.) return -1;
    if(x[0]>=n) return -1;
    auto& c=rows[U(x[0])];
    if(stage==Evidence) x[5]=vote(c,x,goal);
    if(stage==Late) x[5]=late(c,x);
    if(stage==Classify) classify(c,x,goal);
    if(stage==Expand) {
      if(x[1]>=n) return -1;
      expand(c,rows[U(x[1])],x);
    }
    if(stage==Body) body(c,x,goal);
    if(stage==Ties) x[6]=x[1] && x[2]>0?(x[3]>0 && x[4]>0 && x[5]>0?2:1):0;
    // REG-AUTO-RANK-PROJECTION (tests/wasm-auto-rank.test.mjs). Keep
    // evidence that rounded to zero, but never materialize discarded votes
    // or intermediate vendor events. The original index identifies detail.
    if(compact && ((stage==Evidence && (x[5] || x[7])) || (stage==Late && x[5]) ||
        (stage==Classify && x[5]==4 && x[7]) ||
        (stage==Expand && (x[5] || x[6])) ||
        (stage==Body && (x[6] || x[7] || x[8] || x[9] || x[10])))) {
      x[0]=i;
      events[emitted++]=events[i];
    }
  }
  if(stage==Seeds || stage==Scan || stage==Final || stage==Bounded) {

    for(U i=0;i<n;++i) {
      auto& c=rows[i];
      if(!(c.flag&Active)) continue;
      if((stage==Scan || stage==Bounded) && c.score<=10 && (c.flag&Tainted)) continue;
      // An indexed prefix is weaker than a known function. It needs a name.
      if(stage==Bounded && (!(c.flag&Named) || (c.flag&(WeakShape|HasStats)))) continue;
      if(stage==Seeds) {
        // REG-STATE-KEY-SEEDS (tests/state-key-rank.test.mjs): the 40 seeds
        // share their score with callers and callees. State-key points must
        // not push a function with matching text out of them; in an
        // open source game that took the calls-match points from the right one.
        const double state=c.base;
        c.reduction=c.text=0;
        c.base=c.score-state;
        if(state>0 && c.base<=1e-9) continue;
        c.labels[0]=c.labels[1]=0;
      }
      if(stage==Final) {
        const double shown=c.score-c.reduction;
        if(c.score<=0 || ((goal&Semantic) && (shown<=0 || (c.flag&ShapeOnly)))) continue;
        c.base=shown>0?1-hex::auto_math::exp(-shown/45):0;
        // The direction of a text does not show that its input was applied.
        if((goal&Restores) && c.base>0.49) c.base=0.49;
        c.labels[0]=c.base>=0.85?5:c.base>=0.7?4:c.base>=0.5?3:c.base>=0.3?2:1;
        c.labels[1]=0;
      }
      order[used++]=i;
    }
    if(stage!=Scan) sort_indices(order,tmp,used,[&](U a,U b) {
      const auto& l=rows[a];const auto& r=rows[b];
      const auto value=[&](const State& s) {
        return stage==Seeds?s.base:(goal&Semantic)?s.score-s.reduction:s.score;
      };
      const double x=value(l),y=value(r);
      return x!=y?x>y:l.address<r.address;
    });
    if(stage==Seeds) {
      U selected=0;
      for(U i=0;i<used && i<40;++i) if(!(rows[order[i]].flag&Tainted)) order[selected++]=order[i];
      used=selected;
    }
    if(stage==Bounded && used>512) used=512;
    if(stage==Final) {
      U pending=0,remaining=512;
      if((goal&(Store|Numeric))==(Store|Numeric) && !(goal&(KeepTies|Semantic))) {
        for(U i=0,end;i<used && i<limit;i=end) {
          end=i+1;
          while(end<used && rows[order[end]].score==rows[order[i]].score) ++end;
          if(end==i+1) continue;
          if(end-i>remaining) break;
          remaining-=end-i;
          for(U j=i;j<end;++j) {
            const auto& r=rows[order[j]];
            if(r.hits==1 && (r.flag&OwnerHit) && r.score>=18 && !(r.flag&(WeakShape|HasStats))) {
              tmp[pending++]=j;
              rows[order[j]].labels[1]=i+1;
            }
          }
        }
      }
      header[1]=pending;
    }
  }
  if(stage==Ties) {
    if(count>512 || count>n) return -1;
    U slots[512];
    for(U i=0,end;i<count;i=end) {
      end=i+1;
      U group=rows[U(events[i].x[0])].labels[1];
      while(end<count && rows[U(events[end].x[0])].labels[1]==group) ++end;
      U len=0;
      for(U j=i;j<end;++j) if(events[j].x[6]) slots[len++]=j;
      U k=0;
      for(U pass=2;pass;--pass) for(U j=i;j<end;++j) if(events[j].x[6]==pass) {
        events[slots[k++]].x[7]=j+1;
      }
    }
  }
  header[0]=used;
  if(!compact) return 0;
  if(stage==Final) {
    // Include contenders beyond the display limit only where a tie can
    // promote them into the prefix. Keep the denominator in header[0].
    U visible=limit<used?limit:used;
    if(header[1] && tmp[header[1]-1]>=visible) visible=tmp[header[1]-1]+1;
    return static_cast<int32_t>(visible+1);
  }
  return static_cast<int32_t>(emitted+1);
}

extern "C" HEX_WASM_EXPORT("hex_auto_rank_reasons")
int32_t hex_auto_rank_reasons(uint8_t* block,U bytes,U rows,U n) {
  if(!valid(block,bytes) || rows>110000 || n>500000 || bytes!=8*(rows+n)) return -1;
  auto* counts=reinterpret_cast<const U*>(block);
  auto* points=reinterpret_cast<const int32_t*>(counts+rows);
  auto* order=reinterpret_cast<U*>(block+4*(rows+n));
  U begin=0;
  for(U i=0;i<rows;++i) {
    if(counts[i]>n-begin || counts[i]>512) return -1;
    const U end=begin+counts[i];
    for(U j=begin;j<end;++j) {
      U k=j;
      while(k>begin && points[order[k-1]]<points[j]) { order[k]=order[k-1];--k; }
      order[k]=j;
    }
    begin=end;
  }
  return begin==n?0:-1;
}

namespace {
struct ClassRow { double score,vendor; };
struct Method {
  A address;
  double specificity,size,calls,count,display,rank;
  U group,identity,flags,pad;
};
static_assert(sizeof(Method)==72);
double binary_log(double x) {
  const auto bits=__builtin_bit_cast(A,x);
  if((bits&((1ull<<52)-1))==0) return double(int(bits>>52)-1023);
  return hex::auto_math::log(x)*1.4426950408889634;
}
} // namespace

extern "C" HEX_WASM_EXPORT("hex_auto_rank_classes")
int32_t hex_auto_rank_classes(uint8_t* block,U bytes,U n,U goal) {
  if(!valid(block,bytes) || n>200000 || bytes!=n*24) return -1;
  auto* rows=reinterpret_cast<ClassRow*>(block);
  auto* order=reinterpret_cast<U*>(rows+n);
  U count=0;
  for(U i=0;i<n;++i) {
    auto& r=rows[i];
    if(!(r.vendor>=0 && r.vendor<=15 && r.score>=0 && r.score<=2)) return -1;
    const U v=r.vendor;
    // REG-RTTI-FREE. Without vendorConflicts, only the ordinary vendor
    // demotion and the independent system penalty apply.
    if(v && !(v&Low)) {
      const bool conflict=!(goal&NoVendorConflicts) && conflicts(goal,v);
      r.score*=v==System?0.08:conflict?0.15:0.45;
    }
    if(r.score>0) order[count++]=i;
  }
  sort_indices(order,order+n,count,[&](U a,U b){return rows[a].score>rows[b].score;});
  return count>64?64:static_cast<int32_t>(count);
}

extern "C" HEX_WASM_EXPORT("hex_auto_rank_methods")
int32_t hex_auto_rank_methods(uint8_t* block,U bytes,U n,U variable,U max_seeds,U per_class) {
  if(!valid(block,bytes) || n>95000 || bytes!=n*84 || !max_seeds || !per_class) return -1;
  auto* rows=reinterpret_cast<Method*>(block);
  auto* order=reinterpret_cast<U*>(rows+n);
  auto* seen=order+2*n;
  // Multiple vtable slots may point at one function. Assign aliases
  // before applying the per-class cap, without narrowing the target VA.
  if(variable&0x80000000u) {
    variable&=0x7fffffffu;
    for(U i=0;i<n;++i) order[i]=i;
    sort_indices(order,order+n,n,[&](U a,U b){return rows[a].address<rows[b].address;});
    U key=0;
    for(U i=0;i<n;++i) {
      auto& r=rows[order[i]];
      if(i && rows[order[i-1]].address!=r.address) ++key;
      r.identity=key;
      const bool unrelated=(r.flags&2) && !(r.flags&(4|8));
      r.flags=(r.flags&1) || unrelated;
      r.pad=0x52545449;
    }
  }
  __builtin_memset(seen,0,n*4);
  U count=0;
  for(U i=0;i<n;++i) {
    auto& r=rows[i];
    // C9-003 (tests/wasm-auto-rank.test.mjs). binary_log treats +Inf as
    // a power of two. Reject it and NaN weights before comparing ranks.
    if(r.identity>=n || r.group>=64 || !__builtin_isfinite(r.size) || !__builtin_isfinite(r.specificity) ||
       !(r.size>=0 && r.calls>=0 && r.calls<=4294967295.)) return -1;
    if(r.flags || (r.size>0 && r.size<=(variable?8:24))) continue;
    const bool display=r.count>0 && r.display/r.count>=0.6;
    const double complexity=binary_log(r.size<16?16:r.size)+0.8*binary_log(1+r.calls);
    r.rank=r.specificity*(display?0.30:1)*(1+complexity/20);
    if(!__builtin_isfinite(r.rank)) return -1;
    r.flags=display;
    order[count++]=i;
  }
  sort_indices(order,order+n,count,[&](U a,U b){
    const auto& x=rows[a];const auto& y=rows[b];
    if(x.group!=y.group) return x.group<y.group;
    return x.rank>y.rank;
  });
  U kept=0,yielding=0,last=none,added=0;
  for(U i=0;i<count && kept<max_seeds;++i) {
    const auto& r=rows[order[i]];
    if(r.group!=last) {
      if(yielding>=12) break;
      last=r.group;
      added=0;
    }
    if(added>=per_class || seen[r.identity]) continue;
    seen[r.identity]=1;
    if(!added++) ++yielding;
    order[kept++]=order[i];
  }
  sort_indices(order,order+n,kept,[&](U a,U b){return rows[a].rank>rows[b].rank;});
  return static_cast<int32_t>(kept);
}

namespace {
using hex::preset::Text;
using hex::preset::lit;
enum FieldSource : U { IsCxx=1,IsSwift=2,IsCanonical=4,Adapted=8,Unspecified=16,Anonymous=32 };
enum MemberOutput : U { Accepted=1,Canonical=2,Recovered=4,Swift=8,HasName=16,HasProperty=32 };
struct ClassFacts {
  U members,methods,source,vendor,category,has_name,siblings,selectors,conflict,category_hit;
};
struct MemberFacts {
  U source,type,name,prop,get,set,hit,prop_hit,output,fit,strength,getter,setter;
};
// REG-AUTO-MEMBER-POOL (tests/wasm-auto-rank.test.mjs). One
// spelling can be reused by both the ivar and the property. Keep a
// separate row for each link, even if both share a vocabulary mask.
struct MemberLink { U source,type,name,prop,get,set,reserved; };
struct MemberMask { U matched,strong,exact; };
struct MethodFacts { U name,defined,hit; };
static_assert(sizeof(MethodFacts)==3*sizeof(U));
struct Strings {
  const U* offsets;
  const char16_t* data;
  U count;
  Text get(U i) const {
    if(i>=count) return {};
    return {data+offsets[i],offsets[i+1]-offsets[i]};
  }
};
U type_fit(U want,U actual) {
  const U kind=actual&15;
  bool byte=actual&16,boolean=actual&32;
  if(want==1) {
    if(kind==1 || kind==2) return byte && boolean?2:1;
    if(kind>=3 && kind<=9) return 2;
  } else if(want==2) {
    if(kind==3 || (kind==1 && byte)) return 1;
    if(kind>=2 && kind<=9) return 2;
  }
  return 0;
}
bool folded_eq(Text a,Text b) {
  if(a.n!=b.n) return false;
  for(U i=0;i<a.n;++i) if(hex::preset::unicode::lowercase(a[i])!=hex::preset::unicode::lowercase(b[i])) return false;
  return true;
}
U accessor_base(Text selector,Text name) {
  if(!name.n) return 0;
  if(folded_eq(selector,name)) return 1;
  if(folded_eq(selector.slice(0,3),lit(u"set")) && folded_eq(selector.slice(3),name)) return 2;
  if(folded_eq(selector.slice(0,2),lit(u"is")) && folded_eq(selector.slice(2),name)) return 1;
  return 0;
}
U accessor(Text selector,Text name) {
  using namespace hex::preset;
  if(selector.n && selector[selector.n-1]==':') --selector.n;
  while(name[0]=='_') name=name.slice(1);
  U match=accessor_base(selector,name);
  if(match || name[0]!='m') return match;
  if(upper(name[1])) return accessor_base(selector,name.slice(1));
  U i=1;
  while(name[i]=='_') ++i;
  return i>1 && (upper(name[i]) || lower(name[i]))?accessor_base(selector,name.slice(i)):0;
}
void find_accessors(MemberFacts& v,const MethodFacts* methods,U n,Strings text) {
  v.getter=v.setter=0;
  for(U i=0;i<n && (v.get || v.set);++i) {
    const auto& m=methods[i];
    if(!m.name || !m.defined) continue;
    if(m.name==v.get && !v.getter) v.getter=i+1;
    if(m.name==v.set && !v.setter) v.setter=i+1;
  }
  for(U i=0;i<n && !(v.getter && v.setter);++i) {
    const auto& m=methods[i];
    if(!m.name || !m.defined) continue;
    U kind=accessor(text.get(m.name),text.get(v.name));
    if(!kind && v.prop) kind=accessor(text.get(m.name),text.get(v.prop));
    if(kind==1 && !v.getter) v.getter=i+1;
    if(kind==2 && !v.setter) v.setter=i+1;
  }
}

// REG-AUTO-SPARSE-METHODS (tests/wasm-auto-rank.test.mjs). Only surviving
// owners need selector rows. An explicit getter at index 120 still wins
// over an inferred getter at index zero. The 120 limit applies solely
// to class evidence, never to accessor resolution.
U selector_count(const MethodFacts* methods,U count,U mask) {
  U hits=0;
  for(U i=0;i<count && i<120;++i) if(methods[i].hit&mask) ++hits;
  return hits;
}
// REG-AUTO-OWNER-MASKS (tests/wasm-auto-rank.test.mjs). A class with
// no vocabulary hits can still contribute every canonical C++ member, or
// match the current map category. The index is a conservative union only:
// the usual field gate still sees all siblings of each selected class.
int32_t index_owners(U* words,U bytes,U nc,U ni) {
  if(!nc || bytes!=4*(2*nc+3*ni)) return -1;
  const auto* members=words+2*nc;
  U at=0;
  for(U ci=0;ci<nc;++ci) {
    const U count=words[2*ci];
    if(count>ni-at) return -1;
    U matches=words[2*ci+1];
    for(U j=0;j<count;++j,++at) {
      const auto* row=members+3*at;
      if(row[0]>1) return -1;
      matches|=row[0]?~0u:(row[1]|row[2]);
    }
    words[2*ci]=count?matches:0;
    words[2*ci+1]=0; // current category supplied at projection time
  }
  return at==ni?static_cast<int32_t>(nc):-1;
}
int32_t select_owners(U* words,U bytes,U nc,U column,U categories) {
  if(!nc || bytes!=8*nc || !column || column>31) return -1;
  const U mask=1u<<(column-1);
  U kept=0;
  for(U ci=0;ci<nc;++ci) {
    if((words[2*ci]&mask) || (words[2*ci+1]&categories)) words[kept++]=ci;
  }
  return static_cast<int32_t>(kept);
}

// REG-FIELD-LINKS (wasm-auto-structure.test.mjs). Inputs end at the
// packet boundary. Expand each record only after consuming its complete
// payload. A fabricated mask count must not overwrite unread members.
bool expand_members(U* words,U nc,U ni,U masks) {
  if(!nc || nc>1024 || masks>2*ni) return false;
  auto* const end=words+10*nc+7*ni;
  const U* input=end-(2*nc+ni+3*masks);
  for(U ci=0;ci<nc;++ci) {
    const U count=*input++,f=*input++;
    if(f>>24) return false;
    const ClassFacts cls{count,0,f&255,(f>>8)&15,(f>>12)&2047,f>>23,0,0,0,0};
    __builtin_memcpy(words,&cls,sizeof(cls));
    words+=10;
  }
  for(U i=0;i<ni;++i) {
    if(input==end) return false;
    const U f=*input++;
    const U name=(f>>14)&1,prop=(f>>15)&1;
    if(f>>16 || name+prop>masks) return false;
    masks-=name+prop;
    MemberLink row{};
    row.source=f&0x3fff;
    if(name) { row.type=input[0]; row.name=input[1]; row.prop=input[2]; input+=3; }
    if(prop) { row.get=input[0]; row.set=input[1]; row.reserved=input[2]; input+=3; }
    if(input<words+7) return false;
    __builtin_memcpy(words,&row,sizeof(row));
    words+=7;
  }
  return !masks && input==end;
}

int32_t field_accessors(uint8_t* block,U bytes,U nc,U ni,U nm,U nt,U mask,uint8_t* columns=nullptr,bool packed=false) {
  const U fixed=8*nc+16*ni+nm*sizeof(MethodFacts)+4*(nt+1);
  if(fixed>bytes || !nc || !ni) return -1;
  auto* counts=reinterpret_cast<U*>(block);
  auto* rows=counts+2*nc;
  auto* methods=reinterpret_cast<MethodFacts*>(rows+4*ni);
  // REG-ACCESSOR-LINKS (wasm-auto-structure.test.mjs). A selector
  // without an address still contributes a hit but cannot be an accessor.
  // The compact pairs end at the same boundary as the original triples.
  if(packed) {
    const auto* pairs=rows+4*ni+nm;
    for(U i=0;i<nm;++i) {
      const U id=pairs[2*i];
      const MethodFacts row{id>>1,id&1,pairs[2*i+1]};
      __builtin_memcpy(methods+i,&row,sizeof(row));
    }
  }
  const auto* offsets=reinterpret_cast<const U*>(methods+nm);
  if(offsets[0] || offsets[1] || offsets[nt]!=(bytes-fixed)/2) return -1;
  for(U i=0;i<nt;++i) if(offsets[i]>offsets[i+1]) return -1;
  const Strings names{offsets,reinterpret_cast<char16_t*>(block+fixed),nt};
  for(U i=0;i<nm;++i) if(methods[i].name>=nt || methods[i].defined>1) return -1;
  U member=0,method=0;
  for(U ci=0;ci<nc;++ci) {
    const U n=counts[2*ci],m=counts[2*ci+1];
    if(!n || n>ni-member || m>nm-method) return -1;
    // REG-AUTO-ACCESSOR-COLUMNS. The first 120 selectors contribute
    // once per matched goal (one byte suffices). Getter/setter indices
    // are goal independent and still use the complete method list.
    if(columns) {
      auto* counts_by_goal=columns+32*ci;
      __builtin_memset(counts_by_goal,0,32);
      for(U i=0;i<m && i<120;++i) {
        for(U bits=methods[method+i].hit;bits;bits&=bits-1)
          ++counts_by_goal[__builtin_ctz(bits)];
      }
    }
    const U hits=columns?0:selector_count(methods+method,m,mask);
    for(U j=0;j<n;++j) {
      const auto* in=rows+4*member;
      if(in[0]>=nt || in[1]>=nt || in[2]>=nt || in[3]>=nt) return -1;
      MemberFacts v{};
      v.name=in[0]; v.prop=in[1]; v.get=in[2]; v.set=in[3];
      find_accessors(v,methods+method,m,names);
      // Each four-word link is consumed before this three-word write.
      rows[3*member]=hits;
      rows[3*member+1]=v.getter;
      rows[3*member+2]=v.setter;
      ++member;
    }
    method+=m;
  }
  return member==ni && method==nm?static_cast<int32_t>(member):-1;
}
} // namespace

extern "C" HEX_WASM_EXPORT("hex_auto_rank_types")
int32_t hex_auto_rank_types(uint8_t* block,U bytes) {
  if(!valid(block,bytes) || bytes!=192) return -1;
  for(U i=0;i<bytes;++i) block[i]=type_fit(i/64,i%64);
  return 0;
}

// Class, member and selector records reference a per-batch string pool.
// Canonical C++ evidence cannot be discarded on a missing semantic hit.
// Adapted members still obey the same typed name gates as ObjC and Swift.
extern "C" HEX_WASM_EXPORT("hex_auto_rank_fields")
int32_t hex_auto_rank_fields(uint8_t* block,U bytes,U nc,U ni,U nm,U nt,U goal,U want,U categories) {
  if(!valid(block,bytes) || nc>65536 || ni>140000 || nm>500000 || nt>500000 || (bytes&1)) return -1;
  // Column 32 is outside the preset domain. Use it for index creation,
  // projection and the multi-column accessor packet, respectively.
  if(goal==0xa0000001 && !nm && !nt && !want && !categories)
    return index_owners(reinterpret_cast<U*>(block),bytes,nc,ni);
  if(goal==0xa0000002 && !ni && !nm && !nt)
    return select_owners(reinterpret_cast<U*>(block),bytes,nc,want,categories);
  if(goal==0xa0000003 && nt && !want && !categories && bytes>=32*nc)
    return field_accessors(block+32*nc,bytes-32*nc,nc,ni,nm,nt,0,block);
  if(goal==0xa0000004 && nt && want<=31 && !categories) {
    const U prefix=want ? 0 : 32*nc;
    if(bytes<prefix) return -1;
    return field_accessors(block+prefix,bytes-prefix,nc,ni,nm,nt,want ? 1u<<(want-1) : 0,
                           want ? nullptr : block,true);
  }
  const bool packed=(goal&0xe0000000u)==0xc0000000u;
  if(packed) {
    if(nt || (goal&0xc00000)!=0xc00000 || !(goal&0x1f000000) ||
       bytes!=nc*sizeof(ClassFacts)+ni*sizeof(MemberLink) ||
       !expand_members(reinterpret_cast<U*>(block),nc,ni,nm)) return -1;
    goal&=~0x40000000u;
    nm=0;
  }
  const bool sparse=goal&0x80000000u;
  if(sparse) {
    goal&=0x7fffffffu;
    const U column=goal>>24;
    if(!column || column>31) return -1;
    if(nt) return field_accessors(block,bytes,nc,ni,nm,nt,1u<<(column-1));
    if(nm || (goal&0xc00000)!=0xc00000 || bytes!=nc*sizeof(ClassFacts)+ni*sizeof(MemberLink)) return -1;
  } else if(!nt) return -1;
  const bool pooled=goal&0x00400000;
  U fixed=nc*sizeof(ClassFacts)+ni*(pooled?sizeof(MemberLink):sizeof(MemberFacts))
    +nm*sizeof(MethodFacts)+(sparse?0:(nt+1)*4);
  if(fixed>bytes) return -1;
  auto* classes=reinterpret_cast<ClassFacts*>(block);
  auto* fields=reinterpret_cast<MemberFacts*>(classes+nc);
  auto* links=reinterpret_cast<MemberLink*>(classes+nc);
  auto* methods=pooled ? reinterpret_cast<MethodFacts*>(links+ni) : reinterpret_cast<MethodFacts*>(fields+ni);
  auto* offsets=reinterpret_cast<U*>(methods+nm);
  // ID zero denotes the empty spelling. Other member names occupy the
  // first dictionary entries, followed by method-only spellings.
  const MemberMask* masks=nullptr;
  U members=0;
  if(pooled && !sparse) {
    if(!(goal&0x00800000)) return -1;
    // Both offsets of the empty name are zero. Reuse the first slot
    // for the mask count so even two distinct names per member fit.
    members=offsets[0];
    if(members>=nt || members>(bytes-fixed)/sizeof(MemberMask)) return -1;
    fixed+=members*sizeof(MemberMask);
    // C9-004 (tests/wasm-auto-rank.test.mjs). For [1,1,...] reject
    // the nonempty sentinel before overwriting the mask count in slot 0.
    if(offsets[1]!=0) return -1;
    masks=reinterpret_cast<MemberMask*>(offsets+nt+1);
  }
  for(U i=masks?1:0;i<nt;++i) if(offsets[i]>offsets[i+1] || offsets[i+1]>(bytes-fixed)/2) return -1;
  if(masks) offsets[0]=0;
  Strings names{offsets,reinterpret_cast<char16_t*>(block+fixed),nt};
  // REG-AUTO-FIELD-COLUMNS (tests/wasm-auto-rank.test.mjs). Selector
  // matches span all preset goals. The high byte is the requested column
  // plus one. Zero retains the scalar wire format.
  const U column=goal>>24;
  const bool compact=goal&0x00800000;
  if(column>31 || (compact && !column)) return -1;
  const U mask=column ? 1u<<(column-1) : ~0u;
  goal&=0x003fffff;
  // REG-AUTO-FIELD-MASKS (tests/wasm-auto-rank.test.mjs). Project both
  // vocabulary columns at once, then compact accepted records in place.
  // The output cursor can never overtake the currently consumed member.
  const auto project=[mask](U matches,U strong,U exact) -> U {
    return !(matches&mask)?0:(exact&mask)?0x10000:(strong&mask)?6000:1;
  };
  U base=0,method=0,accepted=0;
  for(U ci=0;ci<nc;++ci) {
    auto& cls=classes[ci];
    if(cls.members>ni-base || cls.methods>nm-method) return -1;
    const bool cxx=cls.source&IsCxx;
    if(compact && cxx && (cls.source&64)) cls.has_name=0;
    const U first=accepted;
    cls.siblings=0;
    cls.conflict=foreign(goal,cls.vendor);
    cls.category_hit=!cxx && (cls.category&categories);
    cls.selectors=selector_count(methods+method,cls.methods,mask);
    for(U j=0;j<cls.members;++j) {
      MemberFacts local{};
      auto& v=pooled?local:fields[base+j];
      if(sparse) {
        // The first word combines source and type. Two native vocabulary
        // triples follow. No text or selector strings are needed yet.
        const auto& in=links[base+j];
        local.source=in.source&255;
        local.type=in.source>>8;
        local.hit=project(in.type,in.name,in.prop);
        local.prop_hit=project(in.get,in.set,in.reserved);
      } else if(pooled) {
        const auto& in=links[base+j];
        if(in.name>members || in.prop>members || in.get>=nt || in.set>=nt) return -1;
        const auto hit=[&](U id) -> U {
          if(!id) return 0;
          const auto& m=masks[id-1];
          return project(m.matched,m.strong,m.exact);
        };
        local={in.source,in.type,in.name,in.prop,in.get,in.set,hit(in.name),hit(in.prop),0,0,0,0,0};
      } else if(compact) {
        v.hit=project(v.hit,v.prop_hit,v.output);
        v.prop_hit=project(v.fit,v.strength,v.getter);
      }
      if(cxx && (v.source&Anonymous)) v.hit=0;
      if(v.hit || v.prop_hit) ++cls.siblings;
      v.output=0;
      bool canonical=v.source&IsCanonical;
      bool adapted=!canonical && ((v.source&Adapted) || (cxx && (v.source&(IsCxx|Unspecified))));
      if(!canonical && !adapted && (cxx || (v.source&IsCxx))) continue;
      v.fit=type_fit(want,v.type);
      if(!canonical && !v.hit && !v.prop_hit && (v.fit==2 || (!cls.category_hit && !cls.has_name))) continue;
      v.output=Accepted;
      if(canonical) v.output|=Canonical;
      else if(adapted) v.output|=Recovered;
      else if((v.source|cls.source)&IsSwift) v.output|=Swift;
      if(v.hit) v.output|=HasName;
      if(v.prop_hit) v.output|=HasProperty;
      const U strength=v.hit?v.hit:v.prop_hit;
      v.strength=strength?((strength&0x10000)?3:strength>=6000?2:1):0;
      if(!sparse) find_accessors(v,methods+method,cls.methods,names);
      if(pooled) {
        links[accepted++]={ci,j,v.output,v.fit,v.strength,v.getter,v.setter};
      } else if(compact) {
        v.source=ci;
        v.type=j;
        fields[accepted++]=v;
      }
    }
    if(sparse && first<accepted) {
      // Group length and class context travel only on the leading link.
      links[first].set=accepted-first;
      links[first].reserved=cls.siblings;
      links[first].name|=(cls.has_name<<6)|(cls.conflict<<7)|(cls.category_hit<<8);
    }
    base+=cls.members;
    method+=cls.methods;
  }
  if(base!=ni || method!=nm) return -1;
  if(packed) {
    // 1024 classes need 10 bits. Both the group length and the member
    // slot can reach 140000, so neither may be narrowed to u16.
    auto* out=reinterpret_cast<U*>(block);
    for(U i=0;i<accepted;++i) {
      const MemberLink r=links[i];
      out[3*i]=r.source|(r.set<<10);
      out[3*i+1]=r.type|(r.name<<18)|(r.prop<<27)|(r.get<<29);
      out[3*i+2]=r.reserved;
    }
    return static_cast<int32_t>((accepted<<8)|224|column);
  }
  // The marker distinguishes an empty result from an older scalar engine.
  return static_cast<int32_t>(compact ? (accepted<<8)|(pooled?192:128)|column : column);
}

namespace {
// REG-AUTO-OWNER-ROWS (tests/wasm-auto-rank.test.mjs). Shared names
// can repeat the primary with different whitespace. Trim UTF-16 before
// stable deduplication. An owner without a primary is always shared.
int32_t owner_rows(U* data,U bytes,U count) {
  if(!count || bytes<4 || bytes%2) return -1;
  const U names=data[0];
  const A fixed=4*(1ull+2ull*count+4ull*names);
  if(fixed>bytes || names<count) return -1;
  auto* spans=data+1+2*count;
  auto* order=spans+2*names;
  auto* tmp=order+names;
  const auto* chars=reinterpret_cast<const char16_t*>(tmp+names);
  const U available=(bytes-fixed)/2;
  auto text=[&](U i){return Text{chars+spans[2*i],spans[2*i+1]};};
  U base=0,pos=0;
  for(U i=0;i<count;++i) {
    const U n=data[1+2*i];
    if(!n || n>names-base) return -1;
    for(U j=0;j<n;++j) {
      const U at=base+j,len=spans[2*at+1];
      if(len>available-pos) return -1;
      const auto name=hex::preset::trim(Text{chars+pos,len});
      spans[2*at]=static_cast<U>(name.p-chars);
      spans[2*at+1]=name.n;
      order[j]=at;
      pos+=len;
    }
    sort_indices(order,tmp,n,[&](U a,U b){
      const auto x=text(a),y=text(b);
      if(x.n!=y.n) return x.n<y.n;
      for(U j=0;j<x.n;++j) if(x[j]!=y[j]) return x[j]<y[j];
      return false;
    });
    U used=0,last=none;
    for(U j=0;j<n;++j) {
      const U at=order[j];
      if(!text(at).n) continue;
      if(last!=none && hex::preset::eq(text(at),text(last))) spans[2*at+1]=0;
      else { last=at; ++used; }
    }
    data[2+2*i]=used ? ((data[2+2*i] || !text(base).n)?2:1) : 0;
    base+=n;
  }
  return base==names && pos==available?static_cast<int32_t>(count):-1;
}
} // namespace

// Stable top 120 string-to-class lookups, in score order rather than the
// display order used for the 1200 string reference expansion budget.
extern "C" HEX_WASM_EXPORT("hex_auto_rank_class_refs")
int32_t hex_auto_rank_class_refs(uint8_t* block,U bytes,U count) {
  if(!valid(block,bytes)) return -1;
  // REG-AUTO-RANK-LINKS (tests/wasm-auto-rank.test.mjs). Preserve
  // first encounter order across transfer boundaries. A carry is either
  // absent or a one-based link to a later page. Never create a cycle.
  if((count>>27)==1) {
    count&=0x07ffffffu;
    if(!count || bytes<12) return -1;
    auto* data=reinterpret_cast<U*>(block);
    const U first=data[0], total=data[1], keys=data[2];
    if(!keys || first>total || count>total-first || (3ull+count+keys)*4!=bytes) return -1;
    auto* next=data+3;
    auto* heads=next+count;
    for(U k=0;k<keys;++k) {
      if(heads[k] && (heads[k]<=first+count || heads[k]>total)) return -1;
    }
    for(U i=count;i;--i) {
      const U key=next[i-1];
      if(key>=keys) return -1;
      next[i-1]=heads[key];
      heads[key]=first+i;
    }
    return static_cast<int32_t>(count);
  }
  // Sparse display matches refer to method rows, including repeated
  // slots. The prefix is the cumulative count across transport pages.
  if((count>>28)==1) {
    count&=0x0fffffffu;
    if(!count || bytes%4 || bytes/4<count) return -1;
    auto* data=reinterpret_cast<U*>(block);
    for(U i=count;i<bytes/4;++i) {
      if(data[i]>=count || data[data[i]]==UINT32_MAX) return -1;
      ++data[data[i]];
    }
    return static_cast<int32_t>(count);
  }
  if((count>>29)==1) return owner_rows(reinterpret_cast<U*>(block),bytes,count&0x1fffffffu);
  // REG-AUTO-CLASS-JOIN (tests/wasm-auto-rank.test.mjs). Repeated
  // entries replace the class category. Zero denotes a missing class,
  // including when the only match was a prefix of the class name.
  if((count>>30)==1) {
    count&=0x3fffffffu;
    if(bytes<8 || !count) return -1;
    auto* data=reinterpret_cast<U*>(block);
    const U entries=data[0],keys=data[1];
    if(!keys || !entries || (2ull+entries+count+keys)*4!=bytes) return -1;
    auto* last=data+2+entries+count;
    __builtin_memset(last,0,keys*sizeof(U));
    for(U i=0;i<entries+count;++i) {
      const U id=data[2+i];
      if(id>=keys) return -1;
      if(i<entries) last[id]=i+1;
      else data[i-entries]=last[id];
    }
    return static_cast<int32_t>(count);
  }
  // REG-AUTO-CLASS-REFERENCES (tests/wasm-auto-rank.test.mjs). Each
  // function contributes once per label, even with many sites. Never credit
  // the first named owner of a shared IMP: preserve the null owner bucket.
  if(count&0x80000000u) {
    count&=0x7fffffffu;
    if(!count || count>400000 || bytes<4+count*8) return -1;
    auto* data=reinterpret_cast<U*>(block);
    const U keys=data[0];
    if(!keys || keys>count+1 || bytes!=4*(1+count*2+keys)) return -1;
    auto* pairs=data+1;
    auto* totals=pairs+count*2;
    __builtin_memset(totals,0,keys*sizeof(U));
    U used=0;
    for(U i=0;i<count;++i) {
      const U owners=pairs[i*2],id=pairs[i*2+1];
      if(id>=keys) return -1;
      if(!owners) continue;
      const U key=owners==1?id:0;
      if(!totals[key]++) pairs[2*used++]=key;
    }
    for(U i=0;i<used;++i) pairs[i*2+1]=totals[pairs[i*2]];
    return static_cast<int32_t>(used);
  }
  if(count>400000 || bytes!=count*16) return -1;
  auto* score=reinterpret_cast<double*>(block);
  auto* order=reinterpret_cast<U*>(score+count);
  U used=0;
  for(U i=0;i<count;++i) if(score[i]>=0.5) order[used++]=i;
  sort_indices(order,order+count,used,[&](U a,U b){return score[a]>score[b];});
  return used>120?120:static_cast<int32_t>(used);
}

namespace {
struct Declared { A start,end,refined; };
struct Region { A start,size,not_exec; };
struct Bound { A start,end; };
struct Window { A start,next,observed,flags; };
} // namespace

// Carry the prefix maximum across batches. A non-adjacent declared range
// can still contain a later start even when its immediate predecessor ends.
extern "C" HEX_WASM_EXPORT("hex_auto_rank_overlaps")
int32_t hex_auto_rank_overlaps(uint8_t* block,U bytes,U n) {
  if(!valid(block,bytes) || !n || n>131072 || bytes!=8+28*n) return -1;
  auto* prefix=reinterpret_cast<A*>(block);
  auto* rows=reinterpret_cast<const Declared*>(prefix+1);
  auto* order=reinterpret_cast<U*>(block+8+24*n);
  U count=0;
  for(U i=0;i<n;++i) {
    if(*prefix>rows[i].start) order[count++]=i;
    if(rows[i].end>*prefix) *prefix=rows[i].end;
    if(rows[i].refined>*prefix) *prefix=rows[i].refined;
  }
  return count;
}

// A weak observation may reorder a display tie but cannot establish extent.
extern "C" HEX_WASM_EXPORT("hex_auto_rank_windows")
int32_t hex_auto_rank_windows(uint8_t* block,U bytes,U n,U nr,U ne) {
  if(!valid(block,bytes) || !n || n>512 || nr>64 || ne>64 ||
     bytes!=n*sizeof(Window)+nr*sizeof(Region)+ne*sizeof(Bound)) return -1;
  auto* rows=reinterpret_cast<Window*>(block);
  const auto* regions=reinterpret_cast<const Region*>(rows+n);
  const auto* exec=reinterpret_cast<const Bound*>(regions+nr);
  for(U i=0;i<n;++i) {
    auto& w=rows[i];
    // The upper half may raise the limit for a caller which reads the code.
    A most=w.flags>>32;
    if(!most) most=1024;
    else if(most>32768) return -1;
    bool valid=(w.flags&0xffffffff)==3 && w.observed==w.start && w.next>w.start && w.next-w.start<=most;
    U hits=0;
    for(U j=0;valid && j<nr;++j) {
      const auto& r=regions[j];
      if(!r.size || r.start>w.next || r.size>UINT64_MAX-r.start) continue;
      const A end=r.start+r.size;
      if(end<=w.start) continue;
      ++hits;
      if(r.not_exec || r.start>w.start || end<=w.next) { valid=false;break; }
      U matches=0;
      for(U k=0;k<ne;++k) {
        if(exec[k].start>=end || exec[k].end<=r.start) continue;
        ++matches;
        if(exec[k].start!=r.start || exec[k].end!=end) valid=false;
      }
      if(matches!=1) valid=false;
    }
    w.flags=valid && hits==1;
  }
  return 0;
}

// The two xref consumers use the same bounded byte span. Constant-table
// observations retain their exact declared length and separate 64-row cap.
extern "C" HEX_WASM_EXPORT("hex_auto_rank_spans")
int32_t hex_auto_rank_spans(uint8_t* block,U bytes,U n,U constants,U goal) {
  if(!valid(block,bytes) || !n || n>500000 || constants>1 || bytes!=n*16) return -1;
  auto* data=reinterpret_cast<double*>(block);
  if(!(goal&Program) || (constants && !(goal&Crypto))) return 0;
  const U kept=constants && n>64?64:n;
  for(U i=0;i<kept;++i) {
    double length=data[2*i];
    const double fallback=data[2*i+1];
    if(!(length>0 && length<=9007199254740991. && length==__builtin_floor(length)))
      length=constants?16:fallback;
    if(!constants) length=length<1?1:length>256?256:length;
    if(!__builtin_isfinite(length) || length<=0) return -1;
    data[i]=length;
  }
  return kept;
}


namespace hex::preset {
bool vendor_conflict(uint32_t goal,uint32_t vendor) { return conflicts(goal,vendor); }
}
