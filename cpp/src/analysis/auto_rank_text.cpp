#include "auto_rank_words.hpp"
#if defined(HEX_UNIFIED_WASM)
namespace hex::runtime { Arena* shared_scratch_arena(); }
#endif

namespace hex::preset {
namespace {
enum Mode : U { Labels, Names, ExactText, SymbolDetails, OwnerDetails,
                VendorName, VendorText, VendorSymbol, Learn, TrimmedFirstMatch, OwnerNames, Fields, Rtti, Role, FieldDetails, RawName, ClassScope, FunctionSymbol, AllMatches, SelectorMasks, PatternMasks, OwnerScopes, FreeRtti,
                DirectRtti, TokenRtti };
bool rtti_mode(U mode) {
  return mode==Rtti || mode==FreeRtti || mode==DirectRtti || mode==TokenRtti;
}
enum Check : U {
  Dollar,CodeKeyword,Symbols,Dialogue,Asset,Japanese,
  DiagPrefix,MathSign,DiagIndex,Identifier,
  Accessor,Predicate,DisplayHead,PeripheralToken,Mutator,
  External,DisplayScope,AdInventory,ExternalError,TransportFrame,TransportTail,
  TransportVerb,TransportNamespace,Layer,Storage,Closure,
  Source,CompareExcl,CompareTag,CompareAssert,Libc,Runtime,Swift,File,Unhandled,
  Count
};
// Checks that only a typed request needs (kind 21).
enum Extra : U { Account,Encounter,RestoreInput,RestoreOutput,RestoreSurface,RoutineDiagnostic,ExtraCount };
enum Feature : U {
  NonValue=0,Neutral=1,Value=2,ConstGetter=0,Ordinary=4,Mutation=8,
  Stub=16,Peripheral=32,Context=64,BodyPeripheral=128
};
enum Column : U { Numeric=2,Draw=4,Scoped=8,Currency=16 };
struct Row {
  U index,id,flags,length,offset,size;
  double score,diag,effective;
};
static_assert(sizeof(Row)==48);
struct Answer {
  Text term{};
  double score=0;
};
struct Goal {
  U begin[14],end[14];
  U flags;
  Text asked;
};
// REG-QUERY-DICTIONARY (tests/wasm-query-rank.test.mjs). A typed request is
// a dictionary with one column: "coin timer" carries weighted words beside
// the expressions of the money preset. Kinds 17 to 21 describe it, so free
// text, a quoted label and a preset share one matcher.
enum Request : U { Asked=1,Vocabulary=2,NamesExternal=4,NamesDisplay=8,NamesClosure=16,
                   NamesTransport=32,NamesPresentation=64,Restores=128,BattleFunds=256,
                   Operation=512,Segmented=1024 };
struct Term {
  Text word,field;
  double weight;
  C lead;
  U leads;
  bool ascii;
};
struct Query {
  static constexpr U term_limit=192,subject_limit=24;
  Term* terms;
  Text* subjects;
  Text text,field,label;
  U count,subject_count,options,initials[4];
  Re checks[ExtraCount];
  bool active,described;
  bool complete() const {
    if(!described) return false;
    U needed=0;
    if(options&BattleFunds) needed|=3;
    if(options&Restores) needed|=28;
    if(options&Operation) needed|=32;
    for(U i=0;i<ExtraCount;++i) if((needed&(1u<<i)) && !checks[i].leads) return false;
    return true;
  }
};
struct FieldHit {
  Text term;
  double score;
  U tier;
  bool exact,literal,sequence,words,plural;
};
struct Rule {
  Re re;
  U id,kind,flags;
  Text text;
  bool boundary,leading_boundary;
};
struct Output {
  uint8_t* block;
  U bytes,top,used;
  bool full;
  U* selectors;
  U indexable=0;
  void push(U row,U id,U flags,U length,Text term={},double score=0,double diag=1) {
    if(full || term.n*2+sizeof(Row)>bytes-top-used*sizeof(Row)) { full=true;return; }
    auto* result=reinterpret_cast<Row*>(block+bytes);
    result[-static_cast<int32_t>(++used)]={row,id,flags,length,top/2,term.n,score,diag,score*diag};
    if(term.n) __builtin_memmove(block+top,term.p,term.n*2);
    top+=term.n*2;
  }
};
// The pair index already executes the matcher. Keep the winning span for
// each goal in the current spelling only. Raw and normalized strings have
// different boundaries, even when their characters differ only by case.
struct FirstHit { U rule; Span span; };
struct Hits {
  U mask;
  FirstHit first[31];
};
struct Subject {
  Text raw,norm,label;
  U* map;
  Hits direct,normalized;
  double quality;
  U possible;
  bool terms;
};
template<class Emit> void tokens(Text s,Emit emit) {
  U start=0;
  for(U i=0;i<=s.n;++i) {
    const bool stop=!(upper(s[i]) || lower(s[i]) || digit(s[i]));
    const bool split=upper(s[i]) && (lower(s[i-1]) || digit(s[i-1]) || (upper(s[i-1]) && lower(s[i+1])));
    if(stop || split) {
      if(i>start) emit(s.slice(start,i));
      start=i+stop;
    }
  }
}
struct Terms {
  Text words[32];
  U n,primary;
  static bool same(Text a,Text b) {
    if(a.n!=b.n) return false;
    for(U i=0;i<a.n;++i) if(fold(a[i])!=fold(b[i])) return false;
    return true;
  }
  U lookup(Text token) const {
    for(U i=0;i<n;++i) if(same(words[i],token)) return 1u<<i;
    return 0;
  }
  void add(Text s,bool first,bool& failed) {
    tokens(s,[&](Text token){
      if(token.n<2 || lookup(token)) return;
      if(n==32) { failed=true;return; }
      if(first) primary|=1u<<n;
      words[n++]=token;
    });
  }
};
template<U Limit> struct CandidateSet {
  static constexpr U limit=Limit;
  U bits[limit/32];
  void add(U slot) { if(slot<limit) bits[slot/32]|=1u<<(slot%32); }
  bool has(U slot) const { return slot>=limit || (bits[slot/32]&(1u<<(slot%32))); }
};
// REG-OWNER-COLUMNS (tests/wasm-auto-rank.test.mjs). A "co" prefix
// admits coins and cooldown while other rules need their own prefixes.
// Keep candidate rule IDs in addition to the goal mask. Unindexed goals
// and IDs beyond the fixed bitset always run the original ordered scan.
using Candidates=CandidateSet<128>;
using FieldRules=CandidateSet<1024>;
struct Dictionary {
  Terms query[31];
  Query request;
  Re rtti[3];
  U token_goals[256];

  Patterns vm;
  Rule* rules;
  Re checks[Count],roles[7];
  Goal goals[31];
  U size,columns,extra_begin;
  struct Link { U rule; uint16_t next; uint8_t slot,third; };
  static_assert(Candidates::limit <= 256, "Candidate IDs must fit in Link::slot");
  U singles[1024],pairs[4096],links;
  Candidates always;
  Link heads[1536];
  void add(U& bucket,U rule,U slot,uint8_t third=0) {
    if(links+1>=1536) { always.add(slot);return; }
    heads[++links]={rule,static_cast<uint16_t>(bucket),static_cast<uint8_t>(slot),third};
    bucket=links;
  }
  static U pair(C a,C b) { return ((fold(a)&63)<<6)|(fold(b)&63); }
  // Derive necessary first-code-unit pairs from the compiled expressions.
  // Dynamic classes or optional prefixes conservatively admit more columns.
  // REG-RAW-PREFIX (tests/wasm-auto-rank.test.mjs). A long "aaaa..."
  // can exhaust search's 2M steps even when all branches miss "ab".
  // For raw searches count every visited prefix instruction on both
  // branches. A rejected row cannot run past those instructions.
  static constexpr U prefix_limit=256;
  void index(U pc,U rule,U slot,C first=0,U depth=0,bool anywhere=false,U* visits=nullptr) {
    if(always.has(slot)) return;
    if(depth>(visits?31u:15u)) { always.add(slot);return; }
    while(true) {
      if(visits && ++*visits>prefix_limit) { always.add(slot);return; }
      const auto& x=vm.ins[pc++];
      if(x.op==Split) {
        index(x.a,rule,slot,first,depth+1,anywhere,visits);
        index(x.b,rule,slot,first,depth+1,anywhere,visits);
        return;
      }
      if(x.op==Jump) { pc=x.a;continue; }
      if(x.op==Start || x.op==Boundary) continue;
      // Vendor prefixes may start with ^_?. Ignoring leading optional
      // literals is conservative only for an anywhere filter. The text
      // matcher must run at the true beginning of the match.
      if(anywhere && !first && x.op==Literal && !x.min && x.max==1) continue;
      if(x.op!=Literal || !x.min) {
        if(first) add(singles[fold(first)&1023],rule,slot);
        else always.add(slot);
        return;
      }
      if(first) {
        // REG-RAW-PREFIX. The third literal of "abc" is required at i+2,
        // unlike "ab+c". A zero byte or a collision admits the whole rule.
        uint8_t third=0;
        if(visits && x.max==1 && vm.ins[pc].op==Literal && vm.ins[pc].min) {
          if(++*visits>prefix_limit) { always.add(slot);return; }
          third=static_cast<uint8_t>(fold(vm.ins[pc].a));
        }
        add(pairs[pair(first,x.a)],rule,slot,third);
        return;
      }
      first=x.a;
      if(x.max!=1) { add(singles[fold(first)&1023],rule,slot);return; }
    }
  }
  // REG-LEXICON-COLUMNS (tests/wasm-auto-rank.test.mjs). "max HP" must
  // retain both the max role and HP field. Prefixes only admit candidates;
  // collisions, optional prefixes and exhausted link space must never reject
  // a match. Run the original ordered matcher for each admitted column.
  template<bool raw=false> Candidates candidates(Text s,FieldRules* fields=nullptr) const {
    Candidates result=always;
    // REG-RAW-PREFIX (tests/wasm-auto-rank.test.mjs). For 128 copies of
    // /ab/ over "abab..." the ordered matcher succeeds at position zero.
    // Bound even colliding links and discard partial filtering on overflow.
    U visited=0;
    const auto visit=[&](U k,U i) {
      for(;k;k=heads[k].next) {
        if constexpr(raw) {
          if(++visited>32) return false;
        }
        const auto& head=heads[k];
        if(head.third && head.third!=static_cast<uint8_t>(fold(s[i+2]))) continue;
        if(fields) {
          // REG-OWNER-COLUMNS. Test the leading boundary of "count"
          // at the c in "discount" only when the compiler certifies
          // that first literal. A leading NUL has no such initial.
          const auto& r=rules[head.rule];
          if(r.re.initial && (fold(s[i])!=fold(r.re.initial) ||
             (r.leading_boundary && word(s[i])==word(s[i-1])))) continue;
          fields->add(head.rule);
        }
        result.add(head.slot);
      }
      return true;
    };
    for(U i=0;i<s.n;++i) {
      if(!visit(singles[fold(s[i])&1023],i) || !visit(pairs[pair(s[i],s[i+1])],i)) {
        for(auto& bits:result.bits) bits=none;
        break;
      }
    }
    return result;
  }
  void scan(U bucket,Text s,U i,Hits& hits) {
    while(bucket) {
      const U index=heads[bucket].rule;
      const auto& r=rules[index];
      bucket=heads[bucket].next;
      const U bit=1u<<r.id;
      if(always.bits[0]&bit) continue;
      auto& best=hits.first[r.id];
      // REG-RANK-FIRST (tests/wasm-auto-rank.test.mjs): "wallet coin" must
      // prefer the earlier dictionary rule for coin, even at a later offset.
      // A tie retains the leftmost occurrence because scan advances by unit.
      if(hits.mask&bit) {
        const U kind=rules[best.rule].kind;
        if(kind<r.kind || (kind==r.kind && best.rule<=index)) continue;
      }
      U budget=2000000;
      const U end=vm.run(s,r.re.start,i,budget);
      if(end!=none) {
        hits.mask|=bit;
        best={index,{i,end}};
      }
    }
  }
  void mask(Text s,Hits& result) {
    result.mask=always.bits[0];
    for(U i=0;i<s.n;++i) {
      scan(singles[fold(s[i])&1023],s,i,result);
      scan(pairs[pair(s[i],s[i+1])],s,i,result);
    }
  }
  bool init(Text dict,Memory& mem,U mode,U column) {
    U count=0,units=0;
    bool typed=false;
    for(U i=0;i<dict.n;) {
      if(i+4>dict.n || dict[i+3]>dict.n-i-4) return false;
      if((dict[i] && dict[i]<=9) || dict[i]==13 || dict[i]==21) units+=dict[i+3]+3;
      typed|=dict[i]==18;
      i+=dict[i+3]+4;
      ++count;
    }
    extra_begin=count;
    const U cap=units*2+8;
    rules=mem.take<Rule>(count);
    vm={dict,mem.take<Inst>(cap),cap,0,false};
    if(!rules || !vm.ins) return false;
    U seenChecks=0,seenRoles=0,extra=0;
    // A typed request scores a member itself, and may fall back to its text.
    const bool fields=!typed && (mode==Fields || mode==FieldDetails);
    const bool vendor=mode>=VendorName && mode<=TrimmedFirstMatch;
    for(U i=0;i<dict.n;) {
      U kind=dict[i],id=dict[i+1],flags=dict[i+2],n=dict[i+3];
      i+=4;
      Text s=dict.slice(i,i+n);
      Re re{};
      if((kind && kind<=9) || kind==13 || kind==21) {
        re=vm.compile(i,i+n,flags&1);
        if(vm.failed) return false;
      }
      i+=n;
      bool boundary=false;
      if(kind<=4 || kind==13) {
        if(id>=31) return false;
        auto& g=goals[id];
        if(!kind) {
          if(extra_begin<count || id!=columns++) return false;
          g.flags=flags;
          g.asked=normalize(s,mem,vm.failed,true);
        } else {
          if(id>=columns) return false;
          if(!g.begin[kind]) g.begin[kind]=size;
          else if(g.end[kind]!=size && (fields?(kind==4 || kind==13):kind<=2)) always.add(id);
          g.end[kind]=size+1;
          if(fields && (kind==4 || kind==13)) index(re.start,size,id);
          if(!fields && !vendor && kind<=2) {
            index(re.start,size,id);
            for(U k=0;k<n;++k) if(s[k]=='^' || s[k]=='$' ||
                (s[k]=='\\' && (s[k+1]=='b' || s[k+1]=='B'))) boundary=true;
          }
        }
      } else if(kind==5) {
        if(id!=seenRoles++ || id>=7) return false;
        roles[id]=re;
        if(fields) index(re.start,size,31+id);
      } else if(kind==6) {
        if(id!=seenChecks++ || id>=Count) return false;
        checks[id]=re;
      }
      else if(vendor && kind==7 && size<Candidates::limit) index(re.start,size,size,0,0,true);
      // REG-RAW-PREFIX. /ab/ and /^ab.../ already have a cheap
      // search path, even beside a much longer rule. Do not scan the
      // whole row to prefilter them. Unindexed slots always use the VM.
      else if(mode==AllMatches && kind==7 && size<Candidates::limit && count>=4) {
        if (re.initial || re.anchored || n<16) always.add(size);
        else {
          U visits=0;
          index(re.start,size,size,0,0,false,&visits);
        }
      }
      else if(kind==9) {
        if(id!=extra++ || id>=3) return false;
        rtti[id]=re;
      } else if(kind==14 || kind==15) {
        if(id>=columns) return false;
        query[id].add(s,kind==14,vm.failed);
      } else if(kind>=17 && kind<=21) {
        if(!describe(kind,id,flags,s,re,mem)) return false;
      } else if(kind==16) {
        const bool query=mode==FreeRtti ? id+1==columns : mode==DirectRtti && id==column && id<columns;
        if(!query || !n || (flags!=6 && flags!=10)) return false;
        if(extra_begin==count) extra_begin=size;
      }
      bool leading_boundary=false;
      if(fields && (kind==4 || kind==13 || kind==5)) {
        U pc=re.start;
        while(vm.ins[pc].op==Jump) pc=vm.ins[pc].a;
        leading_boundary=vm.ins[pc].op==Boundary;
      }
      rules[size++]={re,id,kind,flags,s,boundary,leading_boundary};
    }
    if(rtti_mode(mode)) {
      for(U id=0;id<columns;++id) {
        for(U j=0;j<query[id].n;++j) token_goals[token_bucket(query[id].words[j])]|=1u<<id;
      }
    }
    if(request.active && (columns!=1 || !request.complete())) return false;
    return !vm.failed && (!rtti_mode(mode) || extra==3) && (mode==AllMatches || (mode>=VendorName && mode<=TrimmedFirstMatch) || (seenRoles==7 && seenChecks==Count && columns));
  }
  bool describe(U kind,U id,U flags,Text s,Re re,Memory& mem) {
    auto& q=request;
    if(columns!=1) return false;
    if(!q.active) {
      q.terms=mem.take<Term>(Query::term_limit);
      q.subjects=mem.take<Text>(Query::subject_limit);
      if(!q.terms || !q.subjects) return false;
      q.active=true;
    }
    switch(kind) {
      case 17: {
        if(id || !s.n || !flags || flags>1000 || q.count==Query::term_limit) return false;
        Term& t=q.terms[q.count];
        t={s,normalize(s,mem,vm.failed,true),flags/1000.0,0,0,true};
        for(U i=0;i<s.n;++i) if(!alnum(s[i])) t.ascii=false;
        while(t.leads<s.n && s[t.leads]<128 && alnum(s[t.leads])) ++t.leads;
        t.lead=t.leads?fold(s[0]):0;
        if(t.leads) q.initials[t.lead/32]|=1u<<(t.lead%32);
        ++q.count;
        return true;
      }
      case 18:
        if(id || q.described) return false;
        q.described=true;
        q.options=flags;
        q.text=s;
        q.field=normalize(s,mem,vm.failed,true);
        return true;
      case 19:
        if(id || !s.n || q.subject_count==Query::subject_limit) return false;
        q.subjects[q.subject_count++]=s;
        return true;
      case 20:
        if(id || s.n<2 || q.label.n) return false;
        q.label=s;
        return true;
      default:
        if(id>=ExtraCount || q.checks[id].leads) return false;
        q.checks[id]=re;
        return true;
    }
  }
  static bool alnum(C c) { return upper(c) || lower(c) || digit(c); }
  bool asks(U option) const { return request.active && (request.options&option); }
  bool test(Extra key,Text s) {
    return vm.search(request.checks[key],s).start!=none;
  }
  // REG-LEXICON-COLUMNS. "Coin::CoinCoin<T>" has two independent
  // denominators. Tokenize each namespace component once across all goals.
  // Count repeated tokens, but credit each query term only once per component.
  static U token_bucket(Text t) { return (fold(t[0])&31)*8+(t.n&7); }
  void token_scores(Text s,double* best) const {
    U start=0;
    for(U i=0;i<=s.n;++i) {
      if(i<s.n && !(s[i]==':' && s[i+1]==':')) continue;
      U count=0,found[31]={},matched=0;
      tokens(s.slice(start,i),[&](Text token) {
        ++count;
        for(U bits=token_goals[token_bucket(token)];bits;bits&=bits-1) {
          const U id=__builtin_ctz(bits);
          found[id]|=query[id].lookup(token);
          if(found[id]) matched|=1u<<id;
        }
      });
      for(;matched;matched&=matched-1) {
        const U id=__builtin_ctz(matched);
        const U p=found[id]&query[id].primary;
        double score=double(__builtin_popcount(p?p:found[id]))/count;
        if(!p) score*=0.55;
        if(score>best[id]) best[id]=score;
      }
      ++i;
      start=i+1;
    }
  }
  bool test(Check key, Text s) {
    return vm.search(checks[key],s).start!=none;
  }
  // REG-SCRAMBLED-LABEL (tests/wasm-auto-rank.test.mjs). bainary-test keeps
  // scrambled bytes in __const that are all printable and end with zero:
  // "<k?CC:;;C:ooo@A<<=pl>;=pAlkACm;l>kBm>lCkkoCommB@pAAB:<<k@Ap:n<o". The
  // "Ap" in it was reported as a text about stamina. A text with six of the
  // seven characters : to @ and no space or other sign is such data. A type,
  // a path, an address or a format has another sign or fewer of these, and
  // "Stamina=a;b:c<d>" has five.
  static bool scrambled(Text s) {
    U seen=0;
    for(U i=0;i<s.n;++i) {
      if(s[i]>=':' && s[i]<='@') seen|=1u<<(s[i]-':');
      else if(!upper(s[i]) && !lower(s[i]) && !digit(s[i])) return false;
    }
    return __builtin_popcount(seen)>=6;
  }
  // REG-SHORT-NOISE (tests/goal-own-code.test.mjs): "/Cd!" is four bytes of data
  // between two different signs. Its Cd gave four functions as the cooldown.
  static bool short_noise(Text s) {
    if(s.n<3 || s.n>5 || s[0]==s[s.n-1] || s[s.n-1]=='.') return false;
    const auto signs=lit(u"/\\!\"#$&'*,.;?@^`|~");
    if(!in(s[0],signs) || !in(s[s.n-1],signs)) return false;
    for(U i=1;i+1<s.n;++i) if(!upper(s[i]) && !lower(s[i])) return false;
    return true;
  }
  bool exclude(Text s) {
    if(s.n<2 || scrambled(s) || short_noise(s)) return true;
    if(s.n>=12 && find(s,lit(u"aAbBcCdDeFgG"))!=none) return true;
    U punct=0;
    bool high=false;
    for(U i=0;i<s.n;++i) {
      if(s[i]>=128) high=true;
      if(in(s[i],lit(u"{}~^`$|&"))) ++punct;
    }
    return (punct && s.n>=10 && test(Dollar,s)) || (high && garbled(s))
      || (punct>=4 && s.n>=12 && !test(CodeKeyword,s));
  }
  double quality(Text s) {
    double q=s.n>160?0.6:1;
    if(test(Symbols,s)) q-=0.5;
    if(test(Dialogue,s)) q*=0.25;
    else if(test(Asset,s)) q*=0.35;
    else if(test(Japanese,s)) q+=0.1;
    return q<0.15?0.15:q>1.1?1.1:q;
  }
  double diagnostic(Text s) {
    if(test(Source,s)) return 0.15;
    s=trim(s);
    if(test(File,s) || test(Unhandled,s)) return 0.18;
    if(s.n<=48 && !test(CompareExcl,s) && !test(CompareTag,s) && test(CompareAssert,s)) return 0.25;
    if((test(DiagPrefix,s) && !test(MathSign,s)) || test(DiagIndex,s) || test(Identifier,s)) return 0.45;
    return 1;
  }
  Subject prepare(Text s,Memory& mem) {
    Subject sub{};
    mask(s,sub.direct);
    sub.terms=request.active && (request.label.n || mentions(s));
    if(!sub.direct.mask && !sub.terms) {
      bool high=false;
      for(U i=0;i<s.n;++i) if(s[i]>=128 || s[i]=='_' || upper(s[i])) { high=true;break; }
      if(!high) return {};
    }
    U* map=mem.take<U>(s.n);
    if(!map) { vm.failed=true;return {}; }
    __builtin_memset(map,0xff,4*s.n);
    auto norm=normalize(s,mem,vm.failed,false,false,map);
    if(eq(s,norm)) norm={};
    else mask(norm,sub.normalized);
    sub.possible=sub.direct.mask|sub.normalized.mask|+sub.terms;
    if(!sub.possible || exclude(s)) return {};
    if(asks(BattleFunds) && test(Account,norm.n?norm:s) && !test(Encounter,norm.n?norm:s)) return {};
    for(U i=0;i<s.n;++i) if(map[i]==none) map[i]=i?map[i-1]:0;
    sub.raw=s; sub.norm=norm; sub.map=map;
    // REG-QUERY-LABEL-LIFE (tests/wasm-query-rank.test.mjs): the matched label
    // is a slice of this text. In a scratch copy that the caller never saw,
    // "ScoreManager" in "Café::ScoreManager" was reported as "ager loadger".
    if(request.active && request.label.n) sub.label=unicode::normalize(s,mem,vm.failed,nullptr);
    return sub;
  }
  void block(const Goal& g,Text s,uint8_t* avoid,U* map=nullptr,U limit=0) {
    for(U i=g.begin[3];i<g.end[3];++i) {
      for(U start=0;start<s.n;) {
        const auto hit=vm.search(rules[i].re,s,start);
        if(hit.start==none) break;
        if(hit.start<hit.end) {
          U a=map?map[hit.start]:hit.start;
          U b=map?map[hit.end-1]+1:hit.end;
          if(b>a && b<=(map?limit:s.n)) __builtin_memset(avoid+a,1,b-a);
        }
        start=hit.end+(hit.end==hit.start);
      }
    }
  }
  Answer single(const Goal& g,Text s,Memory mem,U kind,Text raw,U* map,
                bool& triggered,bool need_boundary=false,const FirstHit* known=nullptr) {
    if(!s.n) return {};
    if(!known) {
      bool hit=false;
      for(U group=kind;group<=(kind==1?2u:kind) && !hit;++group) {
        for(U i=g.begin[group];i<g.end[group];++i) {
          if(vm.search(rules[i].re,s).start!=none) { hit=true;break; }
        }
      }
      if(!hit) return {};
    }
    auto* avoid=mem.take<uint8_t>(s.n);
    if(!avoid) { vm.failed=true;return {}; }
    __builtin_memset(avoid,0,s.n);
    block(g,s,avoid);
    if(map) block(g,raw,avoid,map,s.n);
    Answer answer{};
    for(U group=kind;group<=(kind==1?2u:kind);++group) {
      if(known && group<rules[known->rule].kind) continue;
      const U begin=known && group==rules[known->rule].kind ? known->rule : g.begin[group];
      for(U i=begin;i<g.end[group];++i) {
        const auto& rule=rules[i];
        if(answer.score && kind!=4 && !rule.boundary) continue;
        U start=0;
        for(U k=0;k<8 && start<s.n;++k) {
          // A blocked first occurrence still counts towards the eight
          // attempts. Continue the original search after its exact end.
          const auto hit=known && known->rule==i && !k ? known->span : vm.search(rule.re,s,start);
          if(hit.start==none) break;
          if(!need_boundary || rule.boundary) triggered=true;
          if(answer.score && kind!=4) break;
          bool blocked=false;
          for(U j=hit.start;j<hit.end;++j) if(avoid[j]) { blocked=true;break; }
          if(!blocked && hit.end>hit.start) {
            if(!answer.score || (kind==4 && !hit.start && hit.end==s.n)) answer={s.slice(hit.start,hit.end),group==2?0.5:1};
            break;
          }
          start=hit.end+(hit.start==hit.end);
        }
        if(answer.score && triggered && (kind!=4 || answer.term.n==s.n)) return answer;
      }
    }
    return answer;
  }
  Answer field_match(U id,Text field,Memory mem,U kind,const FieldRules& possible) {
    const auto& g=goals[id];
    bool triggered=false;
    if(always.has(id)) return single(g,field,mem,kind,{},nullptr,triggered);
    for(U i=g.begin[kind];i<g.end[kind];++i) {
      if(!possible.has(i)) continue;
      const FirstHit hit{i,vm.search(rules[i].re,field)};
      if(hit.span.start!=none)
        return single(g,field,mem,kind,{},nullptr,triggered,false,&hit);
    }
    return {};
  }
  Answer match(U id,Subject& sub,Memory mem,bool filter,bool presence=false) {
    if(!(sub.possible&(1u<<id))) return {};
    if(request.active) return match_request(sub,mem);
    const auto& g=goals[id];
    bool triggered=false;
    const U bit=1u<<id;
    Answer best{};
    if(sub.direct.mask&bit) best=single(g,sub.raw,mem,1,{},nullptr,triggered,false,
                                       always.bits[0]&bit ? nullptr : &sub.direct.first[id]);
    if(best.score && presence) return best;
    if(best.score<1 && (sub.normalized.mask&bit)) {
      auto normalized=single(g,sub.norm,mem,1,sub.raw,sub.map,triggered,filter,
                             always.bits[0]&bit ? nullptr : &sub.normalized.first[id]);
      if(normalized.score>best.score) best=normalized;
    }
    if(presence) return best;
    if(filter && !triggered) return {};
    if(best.score && !sub.quality) sub.quality=quality(sub.raw);
    best.score*=sub.quality;
    return best;
  }
  static bool same(C a,C b) { return unicode::lowercase(a)==unicode::lowercase(b); }
  static bool lead_boundary(Text s,U i) {
    if(!i || !alnum(s[i-1])) return true;
    return upper(s[i]) && (!upper(s[i-1]) || lower(s[i+1]) || digit(s[i+1]));
  }
  static bool tail_boundary(Text s,U end) {
    if(end>=s.n || !alnum(s[end])) return true;
    return upper(s[end]) && (!upper(s[end-1]) || lower(s[end+1]) || digit(s[end+1]));
  }
  // The leading ASCII letters of a word survive the splitting of identifiers,
  // so a pure ASCII text without them cannot match either spelling.
  bool mentions(Text s) const {
    const auto& q=request;
    if(!q.count) return false;
    for(U i=0;i<s.n;++i) if(s[i]>=128) return true;
    for(U i=0;i<s.n;++i) {
      const C c=fold(s[i]);
      if(!(q.initials[c/32]&(1u<<(c%32)))) continue;
      for(U k=0;k<q.count;++k) {
        const auto& t=q.terms[k];
        if(t.lead!=c || t.leads>s.n-i) continue;
        U j=1;
        while(j<t.leads && fold(s[i+j])==fold(t.word[j])) ++j;
        if(j==t.leads) return true;
      }
    }
    return false;
  }
  // Up to eight unblocked occurrences count, as in the preset expressions.
  bool find_term(Text s,const Term& t,const uint8_t* avoid) {
    const Text w=t.word;
    U tries=0;
    for(U i=0;w.n<=s.n && i<=s.n-w.n;++i) {
      if(!same(s[i],w[0])) continue;
      U j=1;
      while(j<w.n && same(s[i+j],w[j])) ++j;
      if(j<w.n) continue;
      if(t.ascii) {
        if(!lead_boundary(s,i)) continue;
        const U end=i+w.n;
        if(w.n<=5 && !tail_boundary(s,end)) {
          if(w.n<5) continue;
          const bool plural=(fold(s[end])=='s' && tail_boundary(s,end+1)) ||
            (fold(s[end])=='e' && fold(s[end+1])=='s' && tail_boundary(s,end+2));
          if(!plural) continue;
        }
      }
      bool blocked=false;
      for(j=i;avoid && j<i+w.n;++j) if(avoid[j]) { blocked=true;break; }
      if(!blocked) return true;
      if(++tries==8) break;
    }
    return false;
  }
  Answer best_term(Text s,const uint8_t* avoid) {
    Answer best{};
    for(U k=0;k<request.count;++k) {
      const auto& t=request.terms[k];
      if(0.85*t.weight>best.score && find_term(s,t,avoid)) best={t.word,0.85*t.weight};
    }
    return best;
  }
  static bool wordlike(U cp) {
    return cp=='_' || unicode::category(cp)!=unicode::Other;
  }
  // A quoted "Coin Bag" names one thing. Let its separators vary, but do not
  // accept it as a part of a longer word.
  Text find_label(Text s) {
    const Text label=request.label;
    const auto separator=[](C c) { return c==' ' || c=='_' || c=='-'; };
    if(!asks(Segmented)) {
      for(U i=0;label.n<=s.n && i<=s.n-label.n;++i) {
        U j=0;
        while(j<label.n && same(s[i+j],label[j])) ++j;
        if(j==label.n) return s.slice(i,i+j);
      }
      return {};
    }
    for(U i=0;i<s.n;++i) {
      if(!same(s[i],label[0])) continue;
      if(i) {
        const U k=i>1 && s[i-1]>=0xdc00 && s[i-1]<0xe000?i-2:i-1;
        if(wordlike(unicode::scalar(s,k))) continue;
      }
      U j=0,at=i;
      while(j<label.n) {
        if(separator(label[j])) {
          while(separator(label[j])) ++j;
          while(at<s.n && separator(s[at])) ++at;
        } else if(at<s.n && same(s[at],label[j])) { ++at;++j; }
        else break;
      }
      if(j==label.n && (at==s.n || !wordlike(unicode::scalar(s,at)))) return s.slice(i,at);
    }
    return {};
  }
  const uint8_t* avoided(const Goal& g,Text s,Memory& mem,Text raw={},U* map=nullptr) {
    if(g.begin[3]==g.end[3]) return nullptr;
    auto* out=mem.take<uint8_t>(s.n);
    if(!out) { vm.failed=true;return nullptr; }
    __builtin_memset(out,0,s.n);
    block(g,s,out);
    if(map) block(g,raw,out,map,s.n);
    return out;
  }
  Answer match_request(Subject& sub,Memory mem) {
    const auto& g=goals[0];
    Answer best{};
    if(request.label.n) {
      Text hit=find_label(sub.label);
      if(!hit.n && sub.norm.n) hit=find_label(sub.norm);
      if(hit.n) best={hit,1};
    } else {
      bool triggered=false;
      const auto one=[&](Text s,const Hits& hits,Text raw,U* map) {
        Answer answer{};
        Memory local=mem;
        if(hits.mask&1) answer=single(g,s,local,1,raw,map,triggered,false,
          always.bits[0]&1?nullptr:&hits.first[0]);
        if(answer.score<1 && sub.terms) {
          const auto term=best_term(s,avoided(g,s,local,raw,map));
          if(term.score>answer.score) answer=term;
        }
        return answer;
      };
      best=one(sub.raw,sub.direct,{},nullptr);
      if(best.score<1 && sub.norm.n) {
        const auto split=one(sub.norm,sub.normalized,sub.raw,sub.map);
        if(split.score>best.score) best=split;
      }
    }
    if(best.score && !sub.quality) sub.quality=quality(sub.raw);
    best.score*=sub.quality;
    return best;
  }
  // "coins" and "coin", "entries" and "entry" are one word. A stem is a prefix
  // of the word, with a y in place of ies.
  struct Stem {
    Text base;
    bool y;
    U size() const { return base.n+y; }
    C at(U i) const { return i<base.n?base[i]:'y'; }
  };
  static Stem stem(Text w) {
    if(w.n<4) return {w,false};
    for(U i=0;i<w.n;++i) if(!lower(w[i])) return {w,false};
    const auto ends=[&](Text end) { return eq(w.slice(w.n-end.n),end); };
    if(w.n>=5 && ends(lit(u"ies"))) return {w.slice(0,w.n-3),true};
    if(ends(lit(u"ss")) || ends(lit(u"us")) || ends(lit(u"is"))) return {w,false};
    if(w.n>=5 && (ends(lit(u"ches")) || ends(lit(u"shes")) || ends(lit(u"xes")) || ends(lit(u"zes"))))
      return {w.slice(0,w.n-2),false};
    return {ends(lit(u"s"))?w.slice(0,w.n-1):w,false};
  }
  static bool same_stem(Text a,Text b) {
    const auto x=stem(a),y=stem(b);
    if(x.size()!=y.size()) return false;
    for(U i=0;i<x.size();++i) if(x.at(i)!=y.at(i)) return false;
    return true;
  }
  // A plural of the request can be longer than the word it matched.
  static bool clear(const uint8_t* avoid,Text s,U at,U n) {
    for(U i=at;avoid && i<at+n && i<s.n;++i) if(avoid[i]) return false;
    return true;
  }
  // Whole words of `words` in sequence. The exact spelling wins over a plural.
  enum Sequence : U { Absent,Stems,Exact };
  static Sequence find_words(Text s,Text words,const uint8_t* avoid) {
    if(!words.n) return Absent;
    bool exact=false;
    U tries=0;
    for(U i=0;words.n<=s.n && i<=s.n-words.n && tries<8;++i) {
      if((i && s[i-1]!=' ') || (i+words.n<s.n && s[i+words.n]!=' ') || !eq(s.slice(i,i+words.n),words)) continue;
      exact=true;
      ++tries;
      if(clear(avoid,s,i,words.n)) return Exact;
    }
    if(exact) return Absent;
    for(U i=0;i<s.n && tries<8;i+=first(s.slice(i)).n+1) {
      Text left=s.slice(i),need=words;
      while(need.n && left.n && same_stem(first(left),first(need))) { left=tail(left);need=tail(need); }
      if(need.n) continue;
      ++tries;
      if(clear(avoid,s,i,words.n)) return Stems;
    }
    return Absent;
  }
  static double coverage(Text s,Text words,const uint8_t* avoid,bool stems) {
    U hit=0,total=0;
    for(Text left=words;left.n;left=tail(left)) {
      const Text w=first(left);
      ++total;
      for(U i=0;i<s.n;) {
        const Text t=first(s.slice(i));
        if((eq(t,w) || (stems && same_stem(t,w))) && clear(avoid,s,i,t.n)) { ++hit;break; }
        i+=t.n+1;
      }
    }
    return total?double(hit)/total:0;
  }
  U member_role(Text field) {
    U role=0;
    while(role<7 && vm.search(roles[role],field).start==none) ++role;
    return role;
  }
  // The name of a member or a key against the typed request. Keep the first of
  // equal scores: vocabulary, then the typed words, then their translations.
  FieldHit match_member(Text name,Memory mem) {
    const auto& g=goals[0];
    const auto& q=request;
    const Text field=normalize(name,mem,vm.failed,true);
    FieldHit best{};
    if(!field.n) return best;
    if(q.label.n) {
      const Text raw=unicode::normalize(name,mem,vm.failed,nullptr);
      bool exact=raw.n==q.label.n;
      for(U i=0;exact && i<raw.n;++i) exact=same(raw[i],q.label[i]);
      const Text hit=find_label(field);
      if(!exact && !hit.n) return best;
      exact=exact || hit.n==field.n;
      return {q.label,exact?1.2:1,exact?2u:0u,exact,true,!exact,false,false};
    }
    const auto* avoid=avoided(g,field,mem);
    const auto consider=[&](const FieldHit& hit) { if(hit.score>best.score) best=hit; };
    bool triggered=false;
    if(g.begin[4]!=g.end[4]) {
      const auto hit=single(g,field,mem,4,{},nullptr,triggered);
      const bool whole=hit.score && eq(hit.term,field);
      if(hit.score) consider({hit.term,whole?1:0.75,0,whole,false,false,false,false});
    }
    if(best.score<0.4 && g.begin[13]!=g.end[13]) {
      const auto hit=single(g,field,mem,13,{},nullptr,triggered);
      if(hit.score) consider({hit.term,0.4,0,false,false,false,false,false});
    }
    const Text asked=q.field;
    if((q.options&Asked) && asked.n>=2) {
      if(eq(field,asked)) {
        const Text a=strip(name),b=strip(q.text);
        if(clear(avoid,field,0,asked.n)) consider({q.text,1.2,a.n && eq(a,b)?1u:2u,true,true,false,false,false});
      } else {
        const auto order=find_words(field,asked,avoid);
        if(order==Exact) consider({q.text,1,0,false,true,true,false,false});
        else if(order==Stems) consider({q.text,0.9,0,false,false,false,false,true});
        else {
          const double cover=coverage(field,asked,avoid,true),exact=coverage(field,asked,avoid,false);
          U long_words=0,all=0,members=0;
          for(Text t=asked;t.n;t=tail(t)) { ++all;if(first(t).n>=2) ++long_words; }
          for(Text t=field;t.n;t=tail(t)) if(first(t).n>=2) ++members;
          if(all>long_words && first(asked).n==1 && long_words) {
            if(cover>=0.99)
              consider({q.text,members<=long_words?0.75:0.45*(double(long_words)/members),0,false,false,false,false,exact<0.99});
          } else if(cover>=0.99 && exact>=0.99) consider({q.text,0.95,0,false,true,false,true,false});
          else if(cover>=0.99) consider({q.text,0.85,0,false,false,false,false,true});
          else if(cover>=0.6) consider({q.text,0.45*cover,0,false,true,false,false,exact<0.6});
        }
      }
    }
    for(U k=0;k<q.count;++k) {
      const auto& t=q.terms[k];
      if(!t.field.n || (t.field.n<2 && t.word.n>1) || (t.field.n<2 && t.field[0]<128)) continue;
      const bool whole=eq(field,t.field);
      const double score=(whole?0.95:0.7)*t.weight;
      if(score<=best.score) continue;
      const auto order=find_words(field,t.field,avoid);
      if(order!=Absent) consider({t.word,score,0,whole,false,false,false,order==Stems});
    }
    if(!best.score && !(q.options&Vocabulary)) {
      auto text=prepare(field,mem);
      const auto hit=match(0,text,mem,false);
      if(hit.score) consider({hit.term,hit.score*0.6,0,false,false,false,false,false});
    }
    if(best.score && !best.literal && !(best.plural && eq(best.term,q.text))) {
      const U role=member_role(field);
      if(!(g.flags&(256u<<role))) best.score*=role<=2?0.45:role<=4?0.7:0.85;
    }
    if(best.score>1) best.score=1;
    return best;
  }
  // A request to restore a saved game must not lead to the code that shows or
  // writes it. This weighs the direction which the words themselves state.
  double direction(Text s,Memory mem) {
    if(!asks(Restores)) return 1;
    const Text split=normalize(s,mem,vm.failed);
    const bool input=test(RestoreInput,split);
    if(test(RestoreSurface,split)) return 0.32;
    if(test(RestoreOutput,split)) return input?0.65:0.18;
    if(!input) return 0.38;
    const auto& q=request;
    if(!q.subject_count) return 1;
    const auto letter=[&](U i) {
      const U cat=unicode::category(unicode::scalar(split,i));
      return cat!=unicode::Other && cat!=unicode::Mark;
    };
    const auto prefixed=[&](Text w,Text head,Text t) {
      if(w.n!=head.n+t.n) return false;
      for(U i=0;i<w.n;++i) if(!same(w[i],i<head.n?head[i]:t[i-head.n])) return false;
      return true;
    };
    for(U k=0;k<q.subject_count;++k) {
      const Text t=q.subjects[k];
      bool plain=true;
      for(U i=0;i<t.n;++i) if(t[i]>=128 || t[i]==' ') plain=false;
      if(!plain) {
        for(U i=0;t.n<=split.n && i<=split.n-t.n;++i) {
          U j=0;
          while(j<t.n && same(split[i+j],t[j])) ++j;
          if(j==t.n) return 1;
        }
        continue;
      }
      for(U i=0;i<split.n;) {
        const U start=i;
        while(i<split.n && letter(i)) ++i;
        const Text w=split.slice(start,i);
        if(w.n && (prefixed(w,{},t) || prefixed(w,lit(u"save"),t) || prefixed(w,lit(u"saved"),t) ||
          (w.n==t.n+1 && fold(w[t.n])=='s' && prefixed(w.slice(0,t.n),{},t)))) return 1;
        if(i==start) ++i;
      }
    }
    return 0.42;
  }
  bool has_peripheral(Text tokens,Text asked) {
    while(tokens.n) {
      Text tok=first(tokens);
      if(test(PeripheralToken,tok) && !contains(asked,tok)) return true;
      tokens=tail(tokens);
    }
    return false;
  }
  U role(const Goal& g,Callable info,Memory mem) {
    if(info.glue || info.ctor) return NonValue;
    Text leaf=normalize(info.leaf,mem,vm.failed,true);
    if(!leaf.n) return Neutral;
    Text owner=normalize(info.owner,mem,vm.failed,true);
    Text a=first(leaf),b=first(tail(leaf));
    const auto asked=g.asked;
    if(test(DisplayHead,a) && !contains(asked,a) && !((g.flags&Draw) && eq(a,lit(u"draw")))) return NonValue;
    if(!contains(asked,lit(u"json"))) {
      for(Text t=leaf;t.n;t=tail(t)) {
        if(contains(lit(u"to from"),first(t)) && eq(first(tail(t)),lit(u"json"))) return NonValue;
      }
    }
    if(g.flags&Numeric) {
      if((test(Predicate,a) && !contains(asked,a)) ||
          (contains(lit(u"is can has should"),b) && !contains(asked,b))) return NonValue;
    }
    if(has_peripheral(owner,asked)) return NonValue;
    Text core=leaf;
    for(U i=0;i<3;++i) {
      auto prefix=vm.search(checks[Accessor],core);
      if(prefix.start!=0) break;
      core=core.slice(prefix.end);
    }
    if(request.active) {
      const auto hit=match_member(core,mem);
      if(!hit.exact && has_peripheral(leaf,asked)) return NonValue;
      return (g.flags&Numeric) && (hit.exact || hit.score>=0.7)?Value:Neutral;
    }
    bool triggered=false;
    auto field=single(g,core,mem,4,{},nullptr,triggered);
    const bool exact=field.score && eq(field.term,core);
    if(!exact && has_peripheral(leaf,asked)) return NonValue;
    if((g.flags&Numeric) && field.score) {
      if(exact) return Value;
      U r=0;
      while(r<7 && vm.search(roles[r],core).start==none) ++r;
      if(g.flags&(256u<<r)) return Value;
    }
    return Neutral;
  }
  U scope(const Goal& g,Text owner,Memory mem,bool context,U* ordinary=nullptr) {
    if(!(g.flags&Scoped) || !owner.n) return 0;
    U pos=last_scope(owner);
    auto leaf=owner.slice(pos);
    if(leaf.n && leaf[leaf.n-1]==')') {
      U i=leaf.n-1;
      while(i && leaf[i-1]!=')') --i;
      const U at=find(leaf,lit(u"("),i);
      if(at!=none) leaf.n=at;
    }
    auto norm=trim(normalize(leaf,mem,vm.failed));
    auto* writable=const_cast<C*>(norm.p);
    for(U i=0;i<norm.n;++i) writable[i]=fold(norm[i]);
    U result=0;
    // A typed "purchase dialog" is about those very layers.
    const bool sdk=!asks(NamesExternal);
    const bool external=sdk && (test(External,norm) || test(ExternalError,norm));
    const bool ad=sdk && !external && (g.flags&Currency) && test(AdInventory,norm);
    if(external || ((!ad || ordinary) && !asks(NamesDisplay) && test(DisplayScope,norm))) result|=Peripheral;
    if(context && !asks(NamesClosure) && test(Closure,owner)) result|=Context;
    if(ordinary) *ordinary=result;
    if(ad) result|=Peripheral;
    if(!context) return result;
    if((g.flags&Currency) && !test(Storage,norm)) {
      auto ns=pos?normalize(owner.slice(0,pos-2),mem,vm.failed):Text{};
      for(U i=0;i<ns.n;++i) const_cast<C*>(ns.p)[i]=fold(ns[i]);
      if((!asks(NamesPresentation) && test(Layer,norm)) || (!asks(NamesTransport) && (test(TransportFrame,norm) ||
         (test(TransportTail,norm) && (test(TransportVerb,norm)||test(TransportNamespace,ns)))))) result|=Context;
    }
    return result;
  }
  U features(U id,Text name,Callable info,Memory mem,U& length,bool owner) {
    const auto& g=goals[id];
    if(owner) return scope(g,name,mem,true);
    const bool stub=test(Libc,name) || test(Runtime,name) || test(Swift,name);
    auto leaf=normalize(info.leaf,mem,vm.failed,true);
    length=leaf.n?leaf.n:name.n;
    U out=info.is_const?ConstGetter:test(Mutator,first(leaf))?Mutation:Ordinary;
    if(stub) out|=Stub;
    Buf buf(mem,3*name.n+8,vm.failed);
    Text enclosing=owner_of(name,buf);
    out|=scope(g,enclosing,mem,false);
    auto demangled=name.slice(0,find(name,lit(u"(")));
    U pos=last_scope(demangled);
    if(pos && pos<demangled.n) {
      Text candidate=demangled.slice(pos);
      bool ok=!digit(candidate[0]);
      for(U i=0;i<candidate.n;++i) if(!word(candidate[i])) ok=false;
      if(ok) info=callable(candidate);
    }
    U actual=(out&Peripheral)?NonValue:role(g,info,mem);
    if(actual==NonValue) out|=BodyPeripheral;
    return out|(stub?NonValue:actual);
  }
};
} // namespace
} // namespace hex::preset

namespace hex::preset {
namespace {
Text swift_module(Text s) {
  U i=0;
  if(at(s,0,lit(u"_TtC"))) { i=4;if(in(s[i],lit(u"VOP"))) ++i; }
  else {
    if(s[0]=='_') ++i;
    if(s[i]=='$' && in(s[i+1],lit(u"sS"))) i+=2;
    else if(at(s,0,lit(u"_T0"))) i=3;
    else if(at(s,i,lit(u"_T0"))) i+=3;
    else return {};
  }
  U n=number(s,i);
  return n && n<=64 && n<=s.n-i?s.slice(i,i+n):Text{};
}
template<class Emit>
void prefixes(Text s,Emit emit) {
  s=strip(s);
  U k=0;
  while(upper(s[k])) ++k;
  if(k<2) return;
  if(s[k]=='_') {
    if(k<=5) emit(s.slice(0,k+1),true);
    return;
  }
  for(U n=k>5?5:k;n>=2;--n) {
    if(!upper(s[n]) && !lower(s[n])) continue;
    bool has_lower=false;
    for(U i=n;i<s.n;++i) if(lower(s[i])) { has_lower=true;break; }
    emit(s.slice(0,n),has_lower);
  }
}
const Rule* vendor_rule(Dictionary& d,Text name,U kind) {
  const auto possible=kind==7?d.candidates(name):Candidates{};
  for(U i=0;i<d.size;++i) {
    const auto& r=d.rules[i];
    if(r.kind!=kind || (kind==7 && !possible.has(i))) continue;
    if(kind>=10?eq(name,r.text):d.vm.search(r.re,name).start!=none) return &r;
  }
  return nullptr;
}
void vendor(Dictionary& d,Text name,Memory mem,U mode,U row,Output& out) {
  if(mode==VendorSymbol) {
    const bool objc=name[0]=='-' || name[0]=='+';
    Buf b(mem,name.n*3+8,d.vm.failed);
    auto owner=owner_of(name,b);
    // REG-NAMESPACE-OWNER (tests/goal-own-code.test.mjs): the owner of the class
    // CryptoPP::BlockPaddingSchemeDef is "CryptoPP", where the pattern CryptoPP::
    // does not occur. Look the owner up as a class first, then as a namespace.
    if(owner.n && !objc && find(name,lit(u"::"))!=none) {
      const U before=out.used;
      vendor(d,owner,mem,VendorName,row,out);
      if(out.used!=before) return;
      Buf space(mem,owner.n+2,d.vm.failed);
      space.append(owner);
      space.append(lit(u"::"));
      // REG-SHARED-POINTER-OWNER (same test): boost::shared_ptr<Game> is an
      // exception of the pattern, so the namespace with the class has to match too.
      const U found=find(name,space.text()), begin=found==none?name.n:found+space.text().n;
      U end=begin;
      while(end<name.n && word(name[end])) ++end;
      Buf typed(mem,owner.n+2+end-begin,d.vm.failed);
      typed.append(space.text());
      typed.append(name.slice(begin,end));
      if(vendor_rule(d,typed.text(),7)) vendor(d,space.text(),mem,VendorText,row,out);
      return;
    }
    if(owner.n) name=owner;
    // REG-IMPORTED-CATEGORY-VENDOR (tests/objc-imported-category-names.test.mjs):
    // -[UIView(FBViewpointOcclusionDetectingTrackable) vp_level] extends a class
    // of the system. Only its category says that the code belongs to an SDK.
    const U open=objc?find(owner,lit(u"(")):none;
    if(open<owner.n && open && open+2<owner.n && owner[owner.n-1]==')') {
      const U before=out.used;
      vendor(d,owner,mem,VendorName,row,out);
      if(out.used==before) vendor(d,owner.slice(open+1,owner.n-1),mem,VendorName,row,out);
      return;
    }
  }
  auto direct=vendor_rule(d,name,7);
  if(direct) out.push(row,direct->id,7,0);
  if(mode==VendorText || (direct && mode!=Learn)) return;
  Text mod=swift_module(name);
  if(mode==Learn) {
    for(U i=0;i<d.size;++i) if(d.rules[i].kind==8 && d.vm.search(d.rules[i].re,name).start!=none)
      out.push(row,d.rules[i].id,8,0);
    if(mod.n) {
      auto rule=vendor_rule(d,mod,7);
      out.push(row,rule?rule->id:none,12,0,mod);
    }
    prefixes(name,[&](Text p,bool) {
      auto known=vendor_rule(d,p,10);
      out.push(row,known?known->id:none,11,p.n-(p[p.n-1]=='_'),p);
    });
    return;
  }
  if(mod.n) {
    auto hit=vendor_rule(d,mod,12);
    if(hit) { out.push(row,hit->id,12,0,mod);return; }
  }
  const Rule* best=nullptr;
  prefixes(name,[&](Text p,bool has_lower) {
    auto hit=vendor_rule(d,p,11);
    if(!hit || (!has_lower && !vendor_rule(d,p,10))) return;
    if(!best || (!(best->flags&2) && (hit->flags&2))) best=hit;
  });
  if(best) out.push(row,best->id,11,0,best->text);
}

Text outer_name(Text s,Re op,Patterns& vm,Memory& mem) {
  Buf b(mem,s.n+1,vm.failed);
  U angle=0,paren=0;
  for(U i=0;i<s.n;++i) {
    if(!angle && !paren && s[i]=='o' && at(s,i,lit(u"operator"))) {
      auto suffix=s.slice(i);
      const auto hit=vm.search(op,suffix);
      if(hit.start==0 && hit.end) { b.append(suffix.slice(0,hit.end));i+=hit.end-1;continue; }
    }
    if(s[i]=='<') { ++angle;continue; }
    if(s[i]=='>' && angle) { --angle;continue; }
    if(s[i]=='(') { ++paren;continue; }
    if(s[i]==')' && paren) { --paren;continue; }
    if(!angle && !paren) b.put(s[i]);
  }
  return b.text();
}

// REG-RTTI-FREE (wasm-auto-rank.test.mjs). A query such as Bird must
// match BirdController, not Seabird. Treat camel-case cuts as word edges.
bool extraBoundary(Text s,U i,bool start) {
  if(!i || i>=s.n) return true;
  C prev=s[i-1],next=s[i],edge=start?prev:next;
  if(!upper(edge) && !lower(edge) && !digit(edge)) return true;
  return upper(next) && (lower(prev) || digit(prev) ||
    (upper(prev) && (lower(s[i+1]) || digit(s[i+1]))));
}
bool containsExtra(Text s,Text term,U& budget,const uint8_t* blocked) {
  bool ascii=true;
  for(U i=0;i<term.n;++i) if(!upper(term[i]) && !lower(term[i]) && !digit(term[i])) { ascii=false;break; }
  for(U i=0;i+term.n<=s.n;++i) {
    if(!budget) return false;
    --budget;
    if(ascii && !extraBoundary(s,i,true)) continue;
    U j=0;
    for(;j<term.n && unicode::lowercase(s[i+j])==unicode::lowercase(term[j]);++j) {
      if(!budget) return false;
      --budget;
    }
    if(j!=term.n) continue;
    if(blocked) {
      bool skip=false;
      for(U k=i;k<i+j;++k) if(blocked[k]) { skip=true;break; }
      if(skip) continue;
    }
    const U end=i+j;
    if(!ascii || j>5 || extraBoundary(s,end,false)) return true;
    if(j==5 && ((fold(s[end])=='s' && extraBoundary(s,end+1,false)) ||
      (fold(s[end])=='e' && fold(s[end+1])=='s' && extraBoundary(s,end+2,false)))) return true;
  }
  return false;
}
// Simple per-unit lowercase cannot represent expanding U+0130, final
// sigma or supplementary cased letters. Reject these weighted comparisons
// rather than admitting a different owner. Token-only queries are unaffected.
bool simpleCasing(Text text) {
  for(U i=0;i<text.n;++i) {
    const C c=text[i];
    if(c==0x130 || c==0x3a3 || (c>=0xd800 && c<=0xdfff)) return false;
  }
  return true;
}
double extraScore(Dictionary& d,U id,Text s,Memory mem) {
  if(d.exclude(s)) return 0;
  if(!simpleCasing(s)) { d.vm.failed=true;return 0; }
  // #10195: an expanded term must not re-admit a blocked occurrence
  // such as health in healthcheck, even after identifier normalization.
  const auto& g=d.goals[id];
  const bool exclusions=g.begin[3]!=g.end[3];
  U* map=exclusions?mem.take<U>(s.n):nullptr;
  if(exclusions && !map) { d.vm.failed=true;return 0; }
  if(map) __builtin_memset(map,0xff,4*s.n);
  auto norm=normalize(s,mem,d.vm.failed,false,false,map);
  if(!d.vm.failed && !simpleCasing(norm)) d.vm.failed=true;
  if(d.vm.failed) return 0;
  if(eq(s,norm)) norm={};
  uint8_t *raw_block=nullptr, *norm_block=nullptr;
  if(exclusions) {
    raw_block=mem.take<uint8_t>(s.n+norm.n);
    if(!raw_block) { d.vm.failed=true;return 0; }
    __builtin_memset(raw_block,0,s.n+norm.n);
    d.block(g,s,raw_block);
    if(norm.n) {
      norm_block=raw_block+s.n;
      for(U i=0;i<s.n;++i) if(map[i]==none) map[i]=i?map[i-1]:0;
      d.block(g,norm,norm_block);
      d.block(g,s,norm_block,map,norm.n);
    }
  }
  double best=0;
  U budget=1u<<22;
  for(U i=d.extra_begin;i<d.size;++i) {
    const auto& rule=d.rules[i];
    if(rule.kind!=16) continue;
    if(!simpleCasing(rule.text)) { d.vm.failed=true;return 0; }
    if(containsExtra(s,rule.text,budget,raw_block) || containsExtra(norm,rule.text,budget,norm_block)) {
      best=0.85*(rule.flags==10?1.0:0.6);
      if(rule.flags==10) break;
    }
    if(!budget) { d.vm.failed=true;return 0; }
  }
  return best?best*d.quality(s):0;
}

void rtti(Dictionary& d,Text name,Memory mem,U row,Output& out,U mode,U column) {
  // #10195 (wasm-auto-rank.test.mjs): a direct preset uses its own
  // terms. Only callers that requested text scoring opt into patterns.
  const bool patterns=mode==Rtti || mode==DirectRtti;
  const U first=mode==Rtti?0:mode==FreeRtti?d.columns-1:column;
  const U end=mode==Rtti?d.columns:first+1;
  auto& bad=d.vm.failed;
  const bool stl=d.vm.search(d.rtti[0],trim(name)).start!=none;
  const bool lambda=d.vm.search(d.rtti[1],name).start!=none;
  Text outer=outer_name(name,d.rtti[2],d.vm,mem);
  const bool templates=!eq(outer,name);
  auto raw=patterns?d.prepare(name,mem):Subject{};
  auto head=templates && patterns?d.prepare(outer,mem):raw;
  double outer_scores[31]={},full_scores[31]={};
  if(!stl) {
    d.token_scores(outer,outer_scores);
    if(templates) d.token_scores(name,full_scores);
  }
  for(U id=first;id<end;++id) {
    auto text_score=[&](Subject& subject,Text text) {
      const double base=patterns?d.match(id,subject,mem,false).score:0;
      if(d.extra_begin==d.size) return base;
      const double extra=extraScore(d,id,text,mem);
      return extra>base?extra:base;
    };
    double score=outer_scores[id];
    if(!score) score=full_scores[id]*0.35;
    if(!score && !stl) {
      score=text_score(head,outer)*0.35;
      if(!score && templates) score=text_score(raw,name)*0.35*0.35;
    }
    if(lambda) score*=0.35;
    const bool owner=score>0 || ((patterns || stl) && text_score(raw,name)>0);
    if(score || owner) out.push(row,id,owner,0,{},score);
    if(bad) return;
  }
}

void evaluate(Dictionary& d,Text s,Memory mem,U mode,U column,U row,Output& out) {
  if(rtti_mode(mode)) { rtti(d,s,mem,row,out,mode,column);return; }
  if(mode==AllMatches) {
    // A full pass over long inputs can cost more than an early VM hit.
    static constexpr U max_units=256;
    static_assert((max_units+1)*Dictionary::prefix_limit<=2000000);
    // REG-RAW-PREFIX. Only pay for a pre-scan after a full miss
    // on this row, with at least two other indexable searches left.
    // An earlier empty row must not penalize immediate matches here.
    bool probe=out.indexable>=3 && s.n && s.n<=max_units;
    bool filtered=false;
    Candidates possible{};
    U mask=0;
    for(U i=0;i<d.size && !out.full;++i) {
      const auto& rule=d.rules[i];
      // REG-TREE-ROLE-MASKS (wasm-auto-tree.test.mjs). ID 31 is the
      // high bit. Reject 32 even on a miss before shifting by the ID.
      if(rule.kind!=7 || (out.selectors && rule.id>=32)) { d.vm.failed=true;return; }
      if(filtered && !possible.has(i)) continue;
      U steps=0;
      const auto hit=d.vm.search(rule.re,s,0,&steps);
      if(probe && !d.always.has(i)) {
        // Decide once on the first eligible rule. A hit or a cheap
        // leading-bitmap miss keeps the original ordered search.
        probe=false;
        if(hit.start==none && steps>=2*s.n) {
          possible=d.candidates<true>(s);
          filtered=true;
        }
      }
      if(hit.start==none) continue;
      if(out.selectors) mask|=1u<<rule.id;
      else out.push(row,rule.id,0,hit.start,s.slice(hit.start,hit.end));
    }
    if(out.selectors) out.selectors[row]=mask;
    return;
  }
  // REG-RUST-V0-NAME. Search the words of a complete v0 symbol, never its
  // mangled spelling. As display text such a symbol is not a label at all.
  // The vendor and role rules above and below still see the original name.
  const Callable info=callable(s);
  const Text spelling=info.rust?normalized_callable(info,mem,d.vm.failed):s;
  if(mode==FunctionSymbol) {
    const auto& goal=d.goals[column];
    auto matches=[&](Text text,Memory local) {
      auto raw=d.prepare(text,local);
      if(d.match(column,raw,local,false).score) return true;
      const auto norm=normalized_callable(callable(text),local,d.vm.failed);
      if(!norm.n || eq(norm,text)) return false;
      auto expanded=d.prepare(norm,local);
      return d.match(column,expanded,local,false).score!=0;
    };
    const U role=d.role(goal,info,mem);
    bool exact=false;
    if(matches(spelling,mem) || (info.leaf.n && matches(info.leaf,mem))) {
      Text base=info.leaf;
      if(!base.n) {
        base=s;
        if((s[0]=='-' || s[0]=='+') && s[1]=='[') {
          U i=2;
          while(i<s.n && !space(s[i])) ++i;
          if(i>2 && i<s.n) base=s.slice(i+1);
        }
        if(base[base.n-1]==']') --base.n;
      }
      const auto norm=normalize(base,mem,d.vm.failed,true);
      const auto field=normalize(norm,mem,d.vm.failed,true);
      if(d.request.active) exact=role==Value || d.match_member(field,mem).exact;
      else {
        bool triggered=false;
        const auto hit=d.single(goal,field,mem,4,{},nullptr,triggered);
        exact=role==Value || (hit.score && eq(hit.term,field));
      }
    }
    out.push(row,column,role,exact);
    return;
  }
  if(mode==Role) {
    out.push(row,column,d.role(d.goals[column],info,mem),0);
    return;
  }
  if(mode==OwnerScopes) {
    // REG-OWNER-COLUMNS (tests/wasm-auto-rank.test.mjs). AdInventory
    // is peripheral only for currency goals. Share leaf normalization,
    // display and closure checks, then attach each variant to its own IDs.
    U plain=0,currency=0;
    for(U id=0;id<d.columns;++id) {
      const auto flags=d.goals[id].flags;
      if(flags&Scoped) ((flags&Currency) ? currency : plain)|=1u<<id;
    }
    U ordinary=0,money=0;
    if(currency) money=d.scope(d.goals[__builtin_ctz(currency)],s,mem,true,plain ? &ordinary : nullptr);
    else if(plain) ordinary=d.scope(d.goals[__builtin_ctz(plain)],s,mem,true);
    const auto mask=[&](U flag) { return (ordinary&flag ? plain : 0) | (money&flag ? currency : 0); };
    if(ordinary || money) out.push(row,0,mask(Peripheral),mask(Context));
    return;
  }
  if(mode==ClassScope) {
    // scope depends only on Scoped and Currency. Compute each variant
    // once per owner even if several goals request the same checks.
    U values[2]={none,none};
    for(U id=0;id<d.columns;++id) {
      const auto& goal=d.goals[id];
      if(!(goal.flags&Scoped)) continue;
      U& features=values[!!(goal.flags&Currency)];
      if(features==none) features=d.scope(goal,s,mem,true);
      if(features) out.push(row,id,features,0);
    }
    return;
  }
  if((mode==Fields || mode==FieldDetails) && d.request.active) {
    const auto hit=d.match_member(s,mem);
    const Text field=normalize(s,mem,d.vm.failed,true);
    const U role=d.member_role(field);
    const bool strong=__builtin_floor(hit.score*10000+0.5)>=6000;
    if(mode==FieldDetails) {
      out.push(row,31,role,s.n-strip(s).n,field);
      if(!out.full) {
        auto& meta=reinterpret_cast<Row*>(out.block+out.bytes)[-static_cast<int32_t>(out.used)];
        meta.score=hit.score>0;
        meta.diag=hit.score>0 && strong;
        meta.effective=hit.exact;
      }
    }
    if(hit.score) out.push(row,0,role|hit.literal<<4|hit.sequence<<5|hit.words<<6|hit.tier<<7|hit.plural<<9,
                           hit.exact,hit.term,hit.score);
    return;
  }
  if(mode==Fields || mode==FieldDetails) {
    Text field=normalize(spelling,mem,d.vm.failed,true);
    FieldRules rules{};
    const auto possible=d.candidates(field,&rules);
    U role=0;
    while(role<7 && (!possible.has(31+role) || d.vm.search(d.roles[role],field).start==none)) ++role;
    // REG-AUTO-FIELD-MASKS (tests/wasm-auto-rank.test.mjs). The member
    // metadata row carries three exact 31-bit columns in its unused doubles.
    // Keep exactness separate: a role penalty can lower an exact match.
    U matched=0,strong=0,exact_matches=0;
    const U meta=out.used;
    if(mode==FieldDetails) out.push(row,31,role,s.n-strip(s).n,field);
    for(U id=0;id<d.columns;++id) {
      if(!possible.has(id)) continue;
      const auto& g=d.goals[id];
      auto hit=d.field_match(id,field,mem,4,rules);
      const bool exact=hit.score && eq(hit.term,field);
      double score=exact?1:0.75;
      if(!hit.score) {
        hit=d.field_match(id,field,mem,13,rules);
        if(!hit.score) continue;
        score=0.4;
      }
      if(!(g.flags&(256u<<role))) score*=role<=2?0.45:role<=4?0.7:0.85;
      matched|=1u<<id;
      if(__builtin_floor(score*10000+0.5)>=6000) strong|=1u<<id;
      if(exact) exact_matches|=1u<<id;
      out.push(row,id,role,exact,hit.term,score);
    }
    if(mode==FieldDetails && !out.full) {
      auto& result=reinterpret_cast<Row*>(out.block+out.bytes)[-1-static_cast<int32_t>(meta)];
      result.score=matched;
      result.diag=strong;
      result.effective=exact_matches;
    }
    return;
  }
  if(mode==TrimmedFirstMatch) { vendor(d,trim(s),mem,VendorText,row,out);return; }
  if(mode>=VendorName && mode<=TrimmedFirstMatch) { vendor(d,s,mem,mode,row,out);return; }
  const bool name=mode==SelectorMasks || mode==RawName || mode==OwnerNames || mode==Names || mode==SymbolDetails || mode==OwnerDetails;
  const bool detail=mode==SymbolDetails || mode==OwnerDetails;
  if(info.rust && !name) return;
  auto raw=d.prepare(spelling,mem);
  Subject normalized{};
  if(name && !info.rust) {
    const auto norm=normalized_callable(info,mem,d.vm.failed);
    if(norm.n && !eq(norm,s)) normalized=d.prepare(norm,mem);
  }
  U possible=detail?(1u<<column):(raw.possible|normalized.possible);
  if(!d.request.active && (mode==Names || mode==OwnerNames)) possible&=raw.direct.mask|normalized.direct.mask;
  double diag=0;
  U selector_mask=0;
  while(possible && !d.vm.failed && !out.full) {
    U id=__builtin_ctz(possible);
    possible&=possible-1;
    // REG-LEXICON-COLUMNS (tests/wasm-auto-rank.test.mjs). "HealthCheck"
    // is blocked while "HealthCheck health" still matches. Scores need
    // quality factors (always >=0.15), presence needs only an unblocked
    // span in either spelling. Keep the same exclusions and attempt limit.
    if(mode==SelectorMasks) {
      if(d.match(id,raw,mem,false,true).score || d.match(id,normalized,mem,false,true).score)
        selector_mask|=1u<<id;
      continue;
    }
    Answer best=d.match(id,raw,mem,mode==Labels);
    if(name) {
      auto score=d.match(id,normalized,mem,false);
      if(score.score && score.score>=best.score) best=score;
    }
    if(!best.score && !detail) continue;
    U flags=0,length=0;
    if(name && mode!=RawName) flags=d.features(id,s,info,mem,length,mode==OwnerDetails || mode==OwnerNames);
    // The last sparse hit carries the full mask for both class and selector lookups.
    else if(mode==RawName || mode==ExactText) flags=(selector_mask|=1u<<id);
    else if(mode==Labels && !diag) {
      diag=d.diagnostic(s);
      if(d.asks(Operation) && diag>0.18 && d.test(RoutineDiagnostic,trim(s))) diag=0.18;
      diag*=d.direction(s,mem);
    }
    if(name && mode!=RawName && d.asks(Restores)) {
      const auto norm=normalized_callable(info,mem,d.vm.failed);
      best.score*=d.direction(mode==OwnerDetails || mode==OwnerNames || !norm.n?s:norm,mem);
    }
    out.push(row,id,flags,length,best.term,best.score,diag?diag:1);
  }
  if(mode==SelectorMasks) out.selectors[row]=selector_mask;
}
} // namespace
} // namespace hex::preset

// [rule descriptors][length-prefixed UTF-16 inputs][compiled rules and
// transient work][reported terms -> ... <- sparse result rows].
extern "C" HEX_WASM_EXPORT("hex_auto_rank_text")
int32_t hex_auto_rank_text(uint8_t* block,uint32_t bytes,uint32_t dict_len,
                           uint32_t count,uint32_t mode,uint32_t column) {
  using namespace hex::preset;
  const auto addr=reinterpret_cast<uintptr_t>(block);
  if(!block || (addr&7) || (bytes&7) || bytes>8u*1024u*1024u || !count || count>8192
     || dict_len>bytes/2 || mode>TokenRtti || (mode==OwnerScopes && column)) return -1;
  // Mode 20 changes only the output of mode 18. Search raw spellings
  // in dictionary order without selector normalization or exclusions.
  const bool masks=mode==SelectorMasks || mode==PatternMasks;
  if(mode==PatternMasks) mode=AllMatches;
#if defined(HEX_UNIFIED_WASM)
  auto* arena=hex::runtime::shared_scratch_arena();
  const auto base=reinterpret_cast<uintptr_t>(arena->base());
  if(addr<base || bytes>arena->used() || addr-base>arena->used()-bytes) return -1;
#elif defined(__wasm__)
  if(uint64_t(addr)+bytes>uint64_t(__builtin_wasm_memory_size(0))*65536u) return -1;
#endif
  auto* data=reinterpret_cast<const C*>(block);
  U i=dict_len,maxlen=0;
  for(U row=0;row<count;++row) {
    if(i>=bytes/2 || data[i]>bytes/2-i-1) return -1;
    if(data[i]>maxlen) maxlen=data[i];
    i+=data[i]+1;
  }
  Memory mem{block+2*i,bytes-2*i};
  auto* dict=mem.take<Dictionary>(1);
  if(!dict) return -1;
  __builtin_memset(dict,0,sizeof(*dict));
  if(!dict->init({data,dict_len},mem,mode,column) || (mode!=AllMatches && (mode<VendorName || mode>TrimmedFirstMatch) && column>=dict->columns)) return -1;
  const U work=8192+maxlen*(dict->request.active?400:mode==AllMatches || (mode>=VendorName && mode<=TrimmedFirstMatch)?8:mode==Labels || mode==ExactText?52:180);
  // Modes 19 and 20 write one mask per input at the tail.
  U* selectors=nullptr;
  if(masks) {
    if(mem.left<count*sizeof(U)) return -1;
    mem.left-=count*sizeof(U);
    selectors=reinterpret_cast<U*>(block+bytes)-count;
  }
  const U avail=mem.left>8192?mem.left-8192:0;
  if(!avail) return -1;
  if(work>avail && count>1) return -2;
  mem.left=work>avail?avail:work;
  Output out{block,bytes,static_cast<U>(mem.p-block)+mem.left,0,false,selectors};
  if(mode==AllMatches && dict->links>=16)
    for(U slot=0;slot<dict->size && slot<Candidates::limit;++slot)
      if(!dict->always.has(slot)) ++out.indexable;
  i=dict_len;
  for(U row=0;row<count;++row) {
    const U len=data[i++];
    evaluate(*dict,{data+i,len},mem,mode,column,row,out);
    if(out.full) return -2;
    if(dict->vm.failed) return -1;
    i+=len;
  }
  return static_cast<int32_t>(selectors?count:out.used);
}
