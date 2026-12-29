#include "auto_rank_pattern.hpp"
#if defined(HEX_UNIFIED_WASM)
namespace hex::runtime { Arena* shared_scratch_arena(); }
#endif

namespace {
using namespace hex::preset;
using V = uint64_t;
bool listed(Text s, Text list, bool ci=true, bool prefix=false) {
  for (U i=0; i<list.n;) {
    const U start=i;
    while (i<list.n && list[i]!='|') ++i;
    const U len=i++-start;
    if (len>s.n || (!prefix && s.n!=len)) continue;
    U j=0;
    while (j<len && (ci ? fold(s[j]) : s[j])==list[start+j]) ++j;
    if (j==len) return true;
  }
  return false;
}

// Pick a source directory only if the path is unambiguous. Never turn the
// username in /Users/<name> or /home/<name> into a subsystem.
Text source_dir(Text s, Text generic) {
  if (s.n<5 || s.n>512) return {};
  if (listed(s,lit(u"http:|https:|ftp:|ftps:|file:|mailto:|data:|about:|javascript:|/usr/|/system/|/library/|/developer/|/applications/|/var/|/private/|/tmp/|/dev/|/proc/|/sys/|c:\\windows\\"),true,true)) return {};
  Text parts[256];
  U count=0, ext=0;
  for (U i=0;i<s.n;) {
    const U start=i;
    while (i<s.n && !in(s[i],lit(u"/\\"))) {
      if (space(s[i]) || in(s[i],lit(u"?*<>|\"'"))) return {};
      if (s[i]=='.') ext=i+1;
      ++i;
    }
    if (i!=start) parts[count++]=s.slice(start,i);
    ++i;
  }
  if (!ext || count<2 || !listed(s.slice(ext),lit(u"c|cc|cpp|cxx|m|mm|swift|rs|go|java|kt"))) return {};
  const U stop=count>=3 && listed(parts[0],lit(u"users|home")) ? 2 : 0;
  for (U i=count-1; i>stop;) {
    auto x=parts[--i];
    if (listed(x,lit(u".|.."))) continue;
    if (listed(x,lit(u"__proto__|constructor|prototype|toString|valueOf"),false)) return {};
    if (x.n==2 && x[1]==':' && (upper(x[0]) || lower(x[0]))) continue;
    if (listed(x,generic)) continue;
    if (x.n<2 || x.n>64) return {};
    for (U j=0;j<x.n;++j) if (!word(x[j]) && !in(x[j],lit(u".+-"))) return {};
    return x;
  }
  return {};
}

U overloading(Text s, U i) {
  if ((i && (word(s[i-1]) || s[i-1]=='$')) || !at(s,i,lit(u"operator"))) return 0;
  U j=i+8;
  while (s[j]==' ') ++j;
  if (at(s,j,lit(u"->*")) || at(s,j,lit(u"<=>")) || at(s,j,lit(u"<<=")) || at(s,j,lit(u">>="))) return j+3;
  if (at(s,j,lit(u"->")) || at(s,j,lit(u"<<")) || at(s,j,lit(u">>")) ||
      at(s,j,lit(u"<=")) || at(s,j,lit(u">="))) return j+2;
  return s[j]=='<' || s[j]=='>' ? j+1 : 0;
}

struct Writer {
  C* p;
  U used=0;
  void add(Text s) { for (U i=0;i<s.n;++i) p[used++]=s[i]; }
};

void split_name(Text s, Writer& out, bool swift, U max_depth) {
  U start=0, depth=0, count=0;
  for (U i=0;i<=s.n;) {
    if (!swift && s[i]=='o') {
      const U j=overloading(s,i);
      if (j) { i=j; continue; }
    }
    if (s[i]=='<') ++depth;
    if (s[i]=='>' && depth) --depth;
    if (i==s.n || (!depth && (swift ? s[i]=='.' : at(s,i,lit(u"::"))))) {
      const Text part=trim(s.slice(start,i));
      if (part.n) {
        if (count && count<max_depth) out.p[out.used++]=0;
        else if (count) out.add(swift?lit(u"."):lit(u"::"));
        ++count;
        out.add(part);
      }
      i+=swift?1:2;
      start=i;
    } else ++i;
  }
}

void qualified(Text s, Writer& out, bool swift, bool as_symbol) {
  U angle=0, parens=0, start=0, count=0, separator=0;
  for (U i=0;i<=s.n;++i) {
    if (s[i]=='<') ++angle;
    else if (s[i]=='>' && angle) --angle;
    else if (s[i]=='(') ++parens;
    else if (s[i]==')' && parens) --parens;
    if (i==s.n || (count<31 && !angle && !parens && (swift ? s[i]=='.' : at(s,i,lit(u"::"))))) {
      const auto part=trim(s.slice(start,i));
      if (part.n) {
        if (count++) {
          separator=out.used;
          if (as_symbol) out.add(lit(u"::")); else out.p[out.used++]=0;
        }
        out.add(part);
      }
      if (!swift) ++i;
      start=i+1;
    }
  }
  if (as_symbol) {
    if (count<2) out.used=0;
    else {
      out.p[separator]=0;
      for (U j=separator+1;j+1<out.used;++j) out.p[j]=out.p[j+1];
      --out.used;
    }
  }
}

// Recognize a complete Objective-C method spelling, including an optional
// category. A partial match must not consume an unrelated C++ symbol.
bool objc_symbol(Text s, Writer& out) {
  if (s.n<6 || !in(s[0],lit(u"+-")) || s[1]!='[' || s[s.n-1]!=']') return false;
  U i=2;
  while (i<s.n && !space(s[i]) && !in(s[i],lit(u"]()"))) ++i;
  if (i==2) return false;
  auto cls=s.slice(2,i);
  if (s[i]=='(') {
    while (i<s.n && s[i]!=')') ++i;
    if (i>=s.n) return false;
    ++i;
  }
  if (!space(s[i])) return false;
  while (i<s.n-2 && space(s[i])) ++i;
  if (i>=s.n-1 || find(s,lit(u"]"),i)!=s.n-1) return false;
  out.p[out.used++]='o'; out.add(cls); out.p[out.used++]=0;
  out.p[out.used++]=s[0]; out.add(s.slice(i,s.n-1));
  return true;
}
void symbol(Text s,Writer& out) {
  if (objc_symbol(s,out) || find(s,lit(u"::"))==none) return;
  const auto op=find(s,lit(u"operator()"));
  const auto split=find(s,lit(u"("),op==none?0:op+10);
  out.p[out.used++]='s';
  qualified(split ? trim(s.slice(0,split)):s,out,false,true);
}

void cluster_label(Text s, Writer& out) {
  U start=0;
  if (at(s,0,lit(u"Function::"))) {
    for (U i=10;i<s.n;) {
      if (at(s,i,lit(u"LF::"))) { start=i+4; break; }
      const U p=find(s,lit(u"::"),i);
      if (p==none || p==i) break;
      i=p+2;
    }
  }
  U count=0;
  for (U i=start;i<=s.n && count<2;) {
    if (i==s.n || at(s,i,lit(u"::"))) {
      if (i!=start) {
        if (count++) out.add(lit(u"::"));
        out.add(s.slice(start,i));
      }
      if (at(s,i,lit(u"::lambda")) || (at(s,i,lit(u"::$_")) && digit(s[i+4]))) break;
      i+=2; start=i;
    } else ++i;
  }
}

// REG-NAME-CLOSURE (tests/semantic-namer.test.mjs). A::open::$_0 was
// "Obj0". The number of a closure ($_0, lambda, lambda#2) names nothing.
bool closure(Text s) {
  U i;
  if (at(s,0,lit(u"$_"))) i=2;
  else if (at(s,0,lit(u"lambda"))) {
    if (s.n==6) return true;
    if (s[6]!='#') return false;
    i=7;
  } else return false;
  if (i==s.n) return false;
  while (i<s.n && digit(s[i])) ++i;
  return i==s.n;
}

Text subject(Text s, Text generic) {
  U depth=0,start=0;
  Text last{}, best{};
  bool use_dot=find(s,lit(u"::"))==none;
  for (U i=0;i<=s.n;++i) {
    if (s[i]=='<') ++depth;
    if (s[i]=='>' && depth) --depth;
    if (i==s.n || (!depth && (use_dot ? s[i]=='.' : at(s,i,lit(u"::"))))) {
      Text part=trim(s.slice(start,i));
      const U pos=find(part,lit(u"<"));
      if (pos) part=part.slice(0,pos);
      if (part.n) {
        last=part;
        if (!closure(part) && !listed(part,generic)) best=part;
      }
      if (!use_dot) ++i;
      start=i+1;
    }
  }
  return best.n ? best : last;
}

// Each text record owns two output units per input unit and four spare
// units. No data-dependent write can reach another record.
// Match the published V2 and V3 query vocabularies. V3 separates the last
// capital of an acronym before applying the 4,096 UTF-16 input ceiling.
void tokens(Text s, Writer& out, bool recovery) {
  U start=0, used=0;
  auto close=[&]() {
    const auto candidate=Text{out.p+start,out.used-start};
    if (candidate.n<2 || listed(candidate,lit(u"a|an|and|are|as|at|be|being|by|current|field|find|for|from|has|have|in|is|it|member|of|on|or|stored|that|the|this|to|used|value|what|where|which|with"),false)) {
      out.used=start;
      return;
    }
    if (candidate.n>4 && candidate[candidate.n-1]=='s' && candidate[candidate.n-2]!='s') --out.used;
    out.p[out.used++]=0;
    start=out.used;
  };
  for (U j=0;j<s.n && used<4096;++j,++used) {
    const C c=s[j], prev=j?s[j-1]:C(0);
    if (upper(c) && (lower(prev) || digit(prev))) close();
    else if (recovery && upper(prev) && upper(c) && lower(s[j+1])) {
      close();
      if (++used>=4096) break;
    }
    if (upper(c) || lower(c) || (digit(c) && out.used>start)) out.p[out.used++]=fold(c);
    else if (c==0x212a) out.p[out.used++]='k';
    else if (c==0x130) { out.p[out.used++]='i'; close(); }
    else close();
  }
  close();
  if (out.used) --out.used;
}

Text leaf(Text s) {
  U from=0;
  for (U j=0;j+1<s.n;++j) if (s[j]==':' && s[j+1]==':') { from=j+2; ++j; }
  return s.slice(from);
}
void tokenize(Text s,Writer& out,bool subject_mode) {
  for (U j=0;j<s.n;++j) {
    const auto c=s[j], prev=j?s[j-1]:C(0);
    if (upper(c) && (lower(prev) || digit(prev) || (subject_mode && upper(prev) && lower(s[j+1])))) out.p[out.used++]=' ';
    out.p[out.used++]=c=='_' || (subject_mode && c=='-') ? ' ' : c;
  }
}
void identifier(Text s,Writer& out) {
  bool first=true;
  for (U j=0;j<s.n && out.used<40;++j) {
    const C c=s[j];
    if (!lower(c) && !upper(c) && !digit(c)) { first=true; continue; }
    if (!out.used && digit(c)) out.add(lit(u"Obj"));
    out.p[out.used++]=first && lower(c) ? c-32 : c;
    first=false;
  }
}

bool transform(U* p, U words, U n, U mode, U limit) {
  const bool compact=mode>>31;
  mode&=0x7fffffff;
  if (n>words/2 || (compact && !n)) return false;
  auto* base=reinterpret_cast<C*>(p+2*n);
  C* packed=base;
  U used=0;
  U left=(words-2*n)*2;
  Text dictionary{};
  for (U i=0;i<n;++i) {
    const U len=p[2*i];
    if (left<4 || len>(left-4)/3) return false;
    Text s{base,len};
    Writer out{base+len};
    if (!i) dictionary=s;
    else if (mode<=1) split_name(s,out,mode,limit);
    else if (mode==2) out.add(source_dir(s,dictionary));
    else if (mode==3) cluster_label(s,out);
    else if (mode==19) {
      const U separator=find(s,lit(u"\0"));
      if (separator==none) return false;
      cluster_label(s.slice(separator+1),out);
      if (!out.used) out.add(s.slice(0,separator));
    }
    else if (mode==4 || mode==5) {
      tokenize(s,out,mode==5);
    } else if (mode==6) out.add(subject(s,dictionary));
    else if (mode==7) {
      for (U j=len;j;) {
        const U end=j;
        while (j && s[j-1]!='/') --j;
        const auto part=s.slice(j,end);
        if (listed(part,dictionary)) {
          for (U k=0;k<part.n;++k) out.p[out.used++]=fold(part[k]);
          break;
        }
        if (j) --j;
      }
    } else if (mode==8 || mode==9) qualified(s,out,mode==9,false);
    else if (mode==10) symbol(trim(s),out);
    else if (mode==11 || mode==12) tokens(s,out,mode==12);
    else if (mode==13) out.add(leaf(s.slice(0,find(s,lit(u"(")))));
    else if (mode==14) out.add(leaf(s));
    else if (mode==15) out.add(trim(s));
    else if (mode==16) {
      if (at(s,0,lit(u"_Z")) || at(s,0,lit(u"__Z"))) out.add(lit(u"1"));
    }
    else if (mode==17) identifier(s,out);
    else if (mode==18) {
      out.p[out.used++]=listed(s,lit(u"objc"))?'2':listed(s,lit(u"swift"))?'3':'1';
    } else return false;
    if (compact) {
      // REG-TREE-TEXT-SPANS (tests/wasm-auto-tree.test.mjs): retain
      // dictionary bytes until all records have used them. Only completed
      // slots are reclaimed. Same length alone is insufficient (a_b -> a b).
      if (!i) packed+=len;
      else {
        const bool same=eq(s,{out.p,out.used});
        p[2*i]=same?none:used;
        if (!same) for (U j=0;j<out.used;++j) packed[used++]=out.p[j];
      }
    }
    p[2*i+1]=out.used;
    left-=3*len+4; base+=3*len+4;
  }
  if (compact) p[1]=used;
  return true;
}

// Two sorted windows share one UTF-16 payload. Consume only the prefix
// proved final by both heads. A single run compacts duplicate owner names.
// Equal owner keys retire together, including at either window's boundary.
bool merge_names(U* p,U words,U n,U split,U unique) {
  if (words<3 || n>(words-3)/3 || split>n || unique>1) return false;
  U* output=p+3;
  U* offsets=output+n;
  auto* chars=reinterpret_cast<const C*>(offsets+2*n);
  const U units=(words-3-3*n)*2;
  for (U k=0;k<n;++k)
    if (offsets[2*k]>units || offsets[2*k+1]>units-offsets[2*k]) return false;
  auto key=[&](U k) { return Text{chars+offsets[2*k],offsets[2*k+1]}; };
  U i=0,j=split,count=0;
  while (i<split && (j<n || split==n)) {
    U index=i;
    if (split==n) ++i;
    else {
      const auto a=key(i),b=key(j);
      U k=0;
      while (k<a.n && k<b.n && a[k]==b[k]) ++k;
      if (k==b.n && k==a.n) {
        ++i;
        if (unique) ++j;
      } else if (k==b.n || (k<a.n && b[k]<a[k])) index=j++;
      else ++i;
    }
    if (unique && (!key(index).n || (count && eq(key(output[count-1]),key(index))))) continue;
    output[count++]=index;
  }
  p[0]=i; p[1]=j-split; p[2]=count;
  return true;
}

bool classify(U* p, U words, U n, U groups) {
  if (n>words/3 || groups>(words-n*3)/9) return false;
  auto* table=p+3*n;
  for (U i=0;i<n;++i) {
    auto* r=p+3*i;
    if (r[0]>=groups) return false;
    auto* votes=table+9*r[0];
    if (r[1]) votes[0]=!votes[0] || r[1]==votes[0] ? r[1] : none;
    for (U j=1;j<=7;++j) votes[j]+=(r[2]>>(j-1))&1;
  }
  for (U i=0;i<groups;++i) {
    U* row=table+i*9;
    U best=0;
    if (row[0]==none) row[0]=0;
    for (U j=1;j<=7;++j) if (row[j]>best) { best=row[j]; row[8]=j; }
  }
  return true;
}

U majority(const U* folder, U total) {
  for (U j=0;j<total;++j) {
    U count=0;
    for (U k=0;k<total;++k) count+=folder[j]==folder[k];
    if (count*5>=total*4) return folder[j];
  }
  return 0;
}

// Caller ids are opaque table keys. Do not give repeated edges extra votes.
bool vote(U* p, U words, U n, U edges,U scoped) {
  if (scoped>1 || n>words/4 || edges>(words-4*n)/2) return false;
  U* data=p+4*n;
  for (U i=0;i<n;++i) {
    auto* row=p+i*4;
    if (row[0]>edges || row[1]>edges-row[0]) return false;
    const U occupied=scoped?row[3]:row[2];
    row[3]=0;
    if (occupied) continue;
    U from[16], folder[16], used=0, total=0;
    for (U j=0;j<row[1];++j) {
      auto* edge=data+(row[0]+j)*2;
      if (scoped && edge[0]==row[2]) continue;
      U pos=0;
      while (pos<used && from[pos]!=edge[0]) ++pos;
      if (pos<used) continue;
      if (used>=16) { total=0; break; }
      from[used++]=edge[0];
      if (edge[1]) folder[total++]=edge[1];
    }
    row[3]=majority(folder,total);
  }
  return true;
}

// One frozen folder table per hop. A window contains 17 words per target
// and streams the same two CSR columns over it, using only bounded scratch.
// Folder 0 is unassigned, none is out of scope. No source state is mutated.
// REG-CSR-INCOMING (tests/wasm-auto-links.test.mjs). A call graph can
// exceed four destination windows. Chain the incoming edges once, in
// reverse, so each target sees its original stream, including duplicates.
// Links are built here from bounded indices, never supplied by the host.
// REG-LARGE-GAME-GRAPH: same bound as CALL_GRAPH_NODE_LIMIT in wasm-suite.js.
constexpr U kGraphNodes=393216;
bool incoming_votes(U* p,U words,U nodes,U edges) {
  if (!nodes || nodes>kGraphNodes || 2ull*nodes+2ull*edges!=words) return false;
  const U* labels=p;
  U* heads=p+nodes;
  const U* src=heads+nodes;
  U* next=heads+nodes+edges;
  for (U v=0;v<nodes;++v) heads[v]=none;
  for (U k=edges;k;--k) {
    const U i=k-1, v=next[i], u=src[i];
    if (v>=nodes || u>=nodes || u==v || labels[v]) continue;
    next[i]=heads[v];
    heads[v]=i;
  }
  for (U v=0;v<nodes;++v) {
    U from[16], folder[16], used=0,total=0;
    for (U i=heads[v];i!=none;i=next[i]) {
      const U u=src[i];
      U j=0;
      while (j<used && from[j]!=u) ++j;
      if (j!=used) continue;
      // The seventeenth distinct caller excludes the hub, even if
      // it is unnamed. Duplicate sites must not consume the cap.
      if (used==16) { total=0; break; }
      from[used++]=u;
      if (labels[u] && labels[u]!=none) folder[total++]=labels[u];
    }
    heads[v]=majority(folder,total);
  }
  return true;
}

bool incoming_owners(U* p,U words,U nodes,U edges) {
  if (!nodes || nodes>kGraphNodes || 3ull*nodes+3ull*edges!=words) return false;
  const U* alias=p;
  const U* labels=alias+nodes;
  U* heads=p+2*nodes;
  U* order=heads+nodes;
  U* src=order+edges;
  U* next=src+edges;
  for (U v=0;v<nodes;++v) heads[v]=none;
  for (U k=edges;k;--k) {
    const U i=k-1;
    order[i]=0;
    if (src[i]>=nodes || next[i]>=nodes) continue;
    const U from=alias[src[i]], to=alias[next[i]];
    if (from>=nodes || to>=nodes) return false;
    if (from==to) continue;
    src[i]=labels[from];
    next[i]=heads[to];
    heads[to]=i;
  }
  for (U v=0;v<nodes;++v) {
    U seen[8],used=0,visits=0,first=none,tail=none;
    // REG-CSR-INCOMING: the first 32 non-self edges consume the
    // budget, including unnamed and repeated owners. Only the first
    // named edge orders a group. Keep at most eight distinct labels.
    for (U i=heads[v];i!=none && visits<32 && used<8;i=next[i],++visits) {
      if (!src[i]) continue;
      U j=0;
      while (j<used && seen[j]!=src[i]) ++j;
      if (j<used) continue;
      if (used) next[tail]=i;
      else first=i;
      tail=i;
      seen[used++]=src[i];
    }
    if (used) order[first]=(v<<4)|used;
  }
  // Compact in first-accepted order before reusing the order column.
  // At most nodes pairs, then at most nodes headers and edges labels.
  U pairs=0;
  for (U i=0;i<edges;++i) if (order[i]) {
    p[pairs++]=order[i];
    p[pairs++]=i;
  }
  U at=2*nodes;
  for (U i=0;i<pairs;i+=2) {
    const U key=p[i], count=key&15;
    p[at++]=key;
    U e=p[i+1];
    for (U j=0;j<count;++j) {
      p[at++]=src[e];
      e=next[e];
    }
  }
  p[0]=at;
  return true;
}

bool csr_vote(U* p,U words,U nodes,U edges,U flags) {
  if (words<2 || nodes>kGraphNodes || nodes>words-2 || flags>3) return false;
  const U first=p[0],count=p[1];
  if (first>nodes || count>nodes-first || count>(words-2-nodes)/17) return false;
  const U header=2+nodes+17*count;
  if (edges>(words-header)/2) return false;
  const U* labels=p+2;
  U* rows=p+2+nodes;
  const U* src=p+header;
  const U* dst=src+edges;
  if (flags&1) for (U i=0;i<count;++i) rows[17*i]=0;
  for (U i=0;i<edges;++i) {
    const U u=src[i],v=dst[i];
    if (u>=nodes || u==v || v<first || v-first>=count || labels[v]) continue;
    U* row=rows+17*(v-first);
    const U used=row[0];
    if (used>16) continue;
    U j=0;
    while (j<used && row[1+j]!=u) ++j;
    if (j<used) continue;
    // REG-AUTO-CSR-WAVE (tests/wasm-auto-tree.test.mjs): 16 callers
    // plus another copy of the first are eligible, but a 17th distinct
    // caller (even one without a folder) excludes this utility hub.
    row[0]=used+1;
    if (used<16) row[1+used]=u;
  }
  if (flags&2) for (U i=0;i<count;++i) {
    const U* row=rows+17*i;
    U folder[16],total=0;
    if (row[0]>17) return false;
    if (row[0]<=16) for (U j=0;j<row[0];++j) {
      const U u=row[1+j];
      if (u>=nodes) return false;
      if (labels[u] && labels[u]!=none) folder[total++]=labels[u];
    }
    rows[i]=majority(folder,total);
  }
  return true;
}

struct Position {
  V va;
  U offset, length, target, reason;
};
struct Ancestor {
  U id, kind, source, reserved, shared;
  bool tier1() const { return (kind==1 || kind==2) && source>=1 && source<=3; }
  bool synthetic() const { return kind==2 && shared; }
  bool valid() const { return (kind==1 || kind==2) && !reserved && !synthetic(); }
};

bool locality(U* p, U words, U n, U ancestors) {
  if (n>words/6 || ancestors>(words-n*6)/5) return false;
  auto* rows=reinterpret_cast<Position*>(p);
  auto* path=reinterpret_cast<Ancestor*>(rows+n);
  U prev=none;
  for (U i=0;i<n;++i) {
    auto& r=rows[i];
    if (r.offset>ancestors || r.length>ancestors-r.offset) return false;
    r.target=r.reason=0;
    const auto* right=path+r.offset;
    if (!r.length || !right->tier1()) continue;
    if (prev!=none && i>prev+1 && i-prev<=65 && r.va-rows[prev].va<=262144) {
      const auto& first=rows[prev];
      auto* left=path+first.offset;
      U target=0, reason=2;
      if (left->id==right->id && !left->synthetic()) {
        if (!left->reserved) { target=left->id; reason=left->kind==1?1:2; }
      } else {
        for (U j=0;j<r.length;++j) {
          const auto& a=right[j];
          U k=0; while (k<first.length && left[k].id!=a.id) ++k;
          if (k==first.length || a.synthetic()) continue;
          if (a.valid()) target=a.id;
          break;
        }
      }
      if (target) for (U j=prev+1;j<i;++j) if (!rows[j].length) {
        rows[j].target=target; rows[j].reason=reason;
      }
    }
    prev=i;
  }
  return true;
}

bool common(U* p,U words,U n) {
  U pos=1, keep=0;
  if (!words) return false;
  for (U i=0;i<n;++i) {
    if (pos>=words || p[pos]>words-pos-1) return false;
    U len=p[pos++];
    if (!i) keep=len?len-1:0;
    else {
      U j=0;
      while (j<keep && j+1<len && p[2+j]==p[pos+j]) ++j;
      keep=j;
    }
    pos+=len;
  }
  p[0]=keep;
  return true;
}

// REG-TREE-SHARED-PATHS (tests/wasm-auto-tree.test.mjs). Split a whole
// batch of owner lists and retain only the shared namespace, never the
// final class segment. A NUL is the segment separator in split_name's
// wire format. Include it in a match to distinguish Foo from Foobar.
// Layout: group counts, per-name lengths, UTF-16 names, split scratch.
bool shared_paths(U* p,U words,U groups,U n,U depth) {
  if (!groups || groups>n || n>words || groups>words-n) return false;
  const auto* lengths=p+groups;
  const U cap=(words-groups-n)*2;
  U units=0;
  for (U i=0;i<n;++i) {
    if (lengths[i]>cap/2-units) return false;
    units+=lengths[i];
  }
  auto* raw=reinterpret_cast<C*>(p+groups+n);
  C* dest=raw;
  U index=0;
  for (U i=0;i<groups;++i) {
    const U count=p[i];
    if (!count || count>n-index) return false;
    U keep=0;
    for (U k=0;k<count;++k) {
      const U len=lengths[index++];
      Writer out{raw+units};
      split_name({raw,len},out,false,depth);
      raw+=len;
      units-=len;
      U limit=k && keep<out.used?keep:out.used;
      keep=0;
      for (U j=0;j<limit;++j) {
        if (k && dest[j]!=out.p[j]) break;
        if (!out.p[j]) keep=j+1;
      }
      if (!k) for (U j=0;j<keep;++j) dest[j]=out.p[j];
    }
    p[i]=keep;
    dest+=keep;
  }
  return index==n;
}

bool counts(U* p, U words, U n) {
  if (n>words/2) return false;
  for (U i=n;i>1;) {
    --i;
    if (p[2*i]>=i) return false;
    p[2*p[2*i]+1]+=p[2*i+1];
  }
  return true;
}

bool policy(U* p,U words) {
  if (words<12) return false;
  double* values=reinterpret_cast<double*>(p);
  constexpr U defaults[]={250000,32,250000};
  for (U i=0;i<3;++i) {
    const auto v=values[i];
    p[6+i]=__builtin_isfinite(v) && (i==2 ? v>0 : v>=1) ? (v>0xffffffff?0xffffffff:U(v)) : defaults[i];
  }
  if (!p[6]) p[6]=1;
  if (!p[7]) p[7]=1;
  p[9]=p[10]?1:p[11]?2:0;
  return true;
}
// Row keys and labels are one-based JS dictionary handles, never addresses.
// Preserve owner and slot precedence independently (a partial record may
// have a name yet require a lower-priority slot). Repeated RTTI data in
// the xref table must not consume the high-priority scoring budget.
struct Meta {
  U owner[3], slot[3], shared[3], write, known, xref;
  U name, slot_src, multi, keep;
};
void select_metadata(Meta& r) {
  r.keep=r.write || (r.xref && (!r.known || r.shared[2]) &&
    ((!r.owner[0] && !r.owner[1] && r.owner[2]) || (!(r.slot[0]&1) && !(r.slot[1]&1) && (r.slot[2]&1)) ||
     (!r.shared[0] && !r.shared[1] && r.shared[2])));
  // Shared-owner list precedence is independent of slot availability.
  U list=0;
  for (U j=0;j<3;++j) if (!list && (r.slot[j]&2)) list=j+1;
  r.name=r.slot_src=r.multi=0;
  for (U j=0;j<(r.keep?3u:2u);++j) {
    if (!r.name) r.name=r.owner[j];
    if (!r.slot_src && (r.slot[j]&1)) r.slot_src=j+1;
    if (r.shared[j]) r.multi=1;
  }
  r.known=list;
}

bool metadata(U* p,U words,U n) {
  if (n>words/16) return false;
  auto* rows=reinterpret_cast<Meta*>(p);
  for (U i=0;i<n;++i) select_metadata(rows[i]);
  return true;
}

// REG-TREE-META-PACKET (tests/wasm-auto-tree.test.mjs). A unified owner
// can lack a slot supplied by RTTI. Keep independent source indices for
// each field. A write tag anywhere in the xref keeps the entire record.
// Each row holds three four-bit presence masks, two xref flags and a tag
// count. Zero in the flat tag column means outside the write vocabulary.
bool metadata_packet(U* p,U words,U n,U tags,bool sparse) {
  if (n>words/2 || tags!=words-2*n || (sparse && n>8192)) return false;
  U used=0;
  const U* ids=p+2*n;
  U at=0;
  for (U i=0;i<n;++i) {
    const U flags=p[2*i], count=p[2*i+1];
    if (flags>=0x4000 || count>tags-at) return false;
    Meta row{};
    for (U j=0;j<3;++j) {
      const U bits=flags>>(4*j);
      row.owner[j]=(bits&1)?j+1:0;
      row.slot[j]=(bits>>1)&3;
      row.shared[j]=(bits>>3)&1;
    }
    row.known=(flags>>12)&1;
    row.xref=(flags>>13)&1;
    for (U k=0;k<count;++k) row.write|=ids[at++]!=0;
    select_metadata(row);
    const U fields=row.name | (row.slot_src<<2) | (row.known<<4);
    if (!sparse) p[i]=fields | (row.multi<<6) | (row.keep<<7) | (row.write<<8);
    else {
      // REG-TREE-META-SPARSE. Unrelated tags need no host record, but
      // a slot alone or an empty shared-owner list still has precedence.
      // 13-bit row index, card flags in place, six source bits at
      // the top. Count plus one word per hit fits the consumed pairs.
      const U choice=(fields<<24) | (row.multi<<23) | (row.keep<<20) | (row.write<<17);
      if (choice) p[++used]=i | choice;
    }
  }
  if (sparse) p[0]=used;
  return at==tags;
}

struct Proof {
  U owner, source, kind, locality, labels, api, crypto, write;
  U rmw, clamped, direct, sibling, sibling_mask, own_mask, subject, folder;
  U confidence, first, second, subject_source, has_write, subject_id, empty_slot, shared;
};
// Evidence::start and the initial Proof::has_write: the purposes that the
// function's own calls match, then two marks for direct crypto evidence.
constexpr U own_crypto=1u<<16, hinted_crypto=1u<<17;
constexpr U large_function=4; // KiB, about 1,000 instructions
// REG-NAME-LOOSE-TOPIC: the `loose` rows of SUBJECT_DICTIONARY, whose topic is
// a guess (SkillRhgr counts a timer, it was updateCombatDamage).
constexpr U loose_topics=0x1bffc0;
static_assert(sizeof(Proof)==96);
bool decide(U* p,U words,U n) {
  if (words<4 || n>(words-4)/24) return false;
  auto* rows=reinterpret_cast<Proof*>(p+4);
  for (U i=0;i<n;++i) {
    auto& r=rows[i];
    const bool first=r.owner || (!r.locality && r.source>=1 && r.source<=3);
    const bool role=r.source==4 || (r.kind&15)==4;
    const bool named=r.labels || r.api || r.crypto;
    // REG-NAME-CONFIDENCE (tests/semantic-namer.test.mjs). The owner and
    // the action have separate grounds; the name is as sure as the weaker
    // one. bainary-test had 12,000 high "save" names from a changed field,
    // and battlecats sub_1000AA4B4 (the whole battle update) "saveHealth".
    // A call shows an action. A word in a text or a changed field only
    // suggests it, and texts of sibling methods say nothing about it.
    const U calls=r.has_write, size=r.kind>>4;
    const bool large=size>=large_function, state=r.write || r.rmw;
    r.has_write=state || (calls&4);
    const bool proof=named || r.has_write;
    r.empty_slot=!r.owner && (!r.source || r.source==7 || (r.locality && !role)) &&
      !proof && !r.direct && !r.shared;
    r.subject_source=r.owner ? 1 : r.folder ? 2 : 3;
    // REG-NAME-SUBJECTS. Its texts name both HP and battle. The first word
    // of the dictionary is not the subject of a text about several.
    if (r.subject_source==3 && U(__builtin_popcount(r.subject))>=(large?2u:3u)) r.subject=0;
    r.subject_id=r.subject ? U(__builtin_ctz(r.subject))+1 : 0;
    // Return a presentation hint in the consumed direct-evidence word.
    // A caller is evidence even when it cannot raise confidence.
    const bool empty=!proof && !r.sibling && !(r.direct&2);
    // An action that is only suggested does not dilute one that is shown.
    U actions[2][2]={}, used[2]={};
    if (first || named || role) {
      const U mask=(r.own_mask&1) ? r.own_mask : 0;
      auto emit=[&](U id,bool sure) {
        const bool shown=sure && !large;
        if (used[shown]<2) actions[shown][used[shown]++]=id;
      };
      const bool save=(calls|mask)&4, verify=mask&2;
      if (mask&64) emit(1,calls&64);
      if (verify) emit(2,calls&(2|own_crypto));
      if (r.crypto && (calls&own_crypto) && ((!save && !verify) || (mask&16)))
        emit(3,calls&(16|hinted_crypto));
      if (save) emit(4,calls&4);
      else {
        // A changed value and a text that names the change agree.
        if ((state && !large) || (mask&512))
          emit(r.clamped ? 5 : 6,r.clamped || (calls&512) || (state && (mask&512)));
        if (mask&8) emit(7,calls&8);
      }
      if (mask&32) emit(8,calls&32);
      if (mask&128) emit(9,calls&128);
      if (mask&256) emit(10,calls&256);
    }
    const bool strong=used[1];
    r.first=actions[strong][0];
    r.second=actions[strong][1];
    r.confidence=!first && !named && !role ? 0 :
      r.owner && strong && !(r.subject_id && (loose_topics>>(r.subject_id-1)&1)) ? 2 :
      r.owner || r.first || r.subject_id || r.subject_source==2 ? 1 : 0;
    ++p[r.confidence];
    r.direct=!empty?0:r.owner && r.confidence==1?2:1;
  }
  return true;
}

// Preserve insertion order while enforcing caps on class pools, caller
// owners, siblings, and labels. The excluded prefix contains own strings.
bool unique_labels(U* p,U words,U groups,U n,U mode) {
  constexpr U caps[]={24,12,12,8,16};
  if (mode>=5) return false;
  const U cap=caps[mode];
  if (groups>words/(4+cap) || n>words-groups*(4+cap)) return false;
  const U* data=p+groups*(4+cap);
  for (U i=0;i<groups;++i) {
    auto* row=p+i*(4+cap);
    U start=row[0], exclude=row[1], len=row[2];
    if (start>n || exclude>n-start || len>n-start-exclude) return false;
    U used=0;
    auto* candidates=data+start+exclude;
    for (U j=0;j<len && used<cap;++j) {
      const U h=candidates[j];
      if (!h) continue;
      U k=0;
      while (k<exclude && data[start+k]!=h) ++k;
      if (k<exclude) continue;
      k=0;
      while (k<used && row[4+k]!=h) ++k;
      if (k==used) row[4+used++]=h;
    }
    row[3]=used;
  }
  return true;
}

bool append_caller(U* row,U name) {
  if (row[0]>=32) return false;
  ++row[0];
  if (!name || row[1]>=8) return false;
  for (U j=0;j<row[1];++j) if (row[j+2]==name) return false;
  row[2+row[1]++]=name;
  return true;
}

bool caller_owners(U* p,U words,U groups,U n) {
  if (groups>words/10 || n>(words-groups*10)/2) return false;
  U* edges=p+groups*10;
  for (U i=0;i<n;++i) {
    const U dst=edges[2*i], name=edges[2*i+1];
    if (dst>=groups) return false;
    U* row=p+10*dst;
    if (row[1]>8) return false;
    edges[2*i+1]=append_caller(row,name) && row[1]==1;
  }
  return true;
}

// REG-TREE-CALLER-RUNS (tests/wasm-auto-tree.test.mjs). A Map entry
// with 65537 copies of B spends one of B's 32 visits, even across
// leases. Run 0 is an indexed edge, where repeats DO spend visits.
// Only accepted owner deltas leave the engine, in first-edge order.
bool caller_runs(U* p,U words,U groups,U n) {
  if (!groups || !n || 11ull*groups+4ull*n!=words) return false;
  U* edges=p+11*groups;
  U used=0;
  for (U i=0;i<n;++i) {
    const U* edge=edges+4*i;
    const U from=edge[0], to=edge[1], run=edge[2], name=edge[3];
    if (from>=groups || to>=groups) return false;
    if (from==to) continue;
    U* row=p+11*to;
    if (row[0]>32 || row[1]>8 || row[1]>row[0]) return false;
    if (run && row[10]==run) continue;
    row[10]=run;
    if (append_caller(row,name)) {
      edges[1+2*used]=to;
      edges[2+2*used++]=name;
    }
  }
  edges[0]=used;
  return true;
}

// REG-AUTO-CSR-OWNERS (tests/wasm-auto-tree.test.mjs): an unnamed
// caller still consumes one of the first 32 edges. Preserve the first
// accepted edge across destination windows, even for aliased node VAs.
bool csr_owners(U* p,U words,U nodes,U edges,U width) {
  // REG-AUTO-CSR-OWNERS: the first accepted edge, not the target
  // window, controls admission. Emit its position and target in the
  // consumed edge prefix, avoiding an order scan per target window.
  const bool compact=width>>31;
  width&=0x7fffffff;
  if (!width || words<1 || nodes>(words-1)/2) return false;
  const U first=p[0], header=1+2*nodes;
  if (first>=nodes || width>nodes-first || width>(words-header)/10) return false;
  const U columns=header+10*width;
  if (edges>(words-columns)/3 || (compact && !edges)) return false;
  const U* alias=p+1;
  const U* labels=alias+nodes;
  auto* src=p+columns;
  auto* dst=src+edges;
  auto* order=dst+edges;
  U accepted=0;
  for (U i=0;i<edges;++i) {
    if (src[i]>=nodes || dst[i]>=nodes) continue;
    const U from=alias[src[i]], to=alias[dst[i]];
    if (from>=nodes || to>=nodes) return false;
    if (from==to || to<first || to-first>=width) continue;
    auto* row=p+header+10*(to-first);
    if (row[0]>32 || row[1]>8 || row[1]>row[0]) return false;
    if (append_caller(row,labels[from]) && row[1]==1) {
      if (compact) { src[accepted]=i; dst[accepted++]=to+1; }
      else order[i]=to+1;
    }
  }
  if (compact) order[0]=accepted;
  return true;
}

// Per function: dictionary offsets for the owner, hints, own strings,
// APIs and class pool. Only direct labels contribute all matches. A
// sibling contributes its namespace alone, after own-string exclusion.
struct Evidence {
  U start, owner, hints, strings, apis, pool;
  U siblings, types, sibling[12], type[12];
};
static_assert(sizeof(Evidence)==32*sizeof(U));
bool evidence_rows(Evidence* rows,U n,const U* data,U units,U rule_ids,bool shared=false) {
  for (U i=0;i<n;++i) {
    auto& r=rows[i];
    if (r.hints>12 || r.strings>16 || r.apis>16 || r.pool>24 ||
        r.start>units || r.hints+r.strings+r.apis+r.pool>units-r.start) return false;
    const auto* hints=data+r.start;
    const auto* own=hints+r.hints;
    const auto* pool=own+r.strings+r.apis;
    r.siblings=r.types=0;
    auto add=[&](U label) {
      if (!label || r.types==12) return;
      for (U k=0;k<r.types;++k) if (r.type[k]==label) return;
      r.type[r.types++]=label;
    };
    for (U j=0;j<r.hints;++j) add(hints[j]);
    U direct=r.hints ? own_crypto|hinted_crypto : 0;
    for (U j=0;j<=r.strings+r.apis;++j) {
      const U id=j?own[j-1]:r.owner;
      if (!id) continue;
      if (id>units || units-id<3 || data[id]>13 || data[id]>units-id-3) return false;
      // REG-TREE-OWNER-POOL (tests/wasm-auto-tree.test.mjs). Two
      // functions with different own strings share one pool, but only
      // their individual siblings may vote. A truncated shared header
      // must never borrow the dictionary length as its subject mask.
      if (shared && !j) {
        const U start=id+3+data[id];
        if (id<3 || data[id-1]>24 || data[id-1]>units-start) return false;
        r.pool=data[id-1];
        pool=data+start;
      }
      if (j>r.strings) direct|=data[id+2]&0x3ff;
      // A call with a crypto marker (CC_SHA256) shows that action itself.
      if (j && data[id]) direct|=j>r.strings ? own_crypto|16u : own_crypto;
      for (U k=0;k<data[id];++k) add(data[id+3+k]);
    }
    for (U j=0;j<r.pool && r.siblings<12;++j) {
      const U id=pool[j];
      if (!id) continue;
      if (id>units || units-id<3) return false;
      U k=0;
      while (k<r.strings && own[k]!=id) ++k;
      if (k<r.strings) continue;
      k=0;
      while (k<r.siblings && r.sibling[k]!=id) ++k;
      if (k<r.siblings) continue;
      r.sibling[r.siblings++]=id;
      if (rule_ids) {
        // The scanner emits in dictionary order. Only its first rule
        // captures a Crypto:: namespace (REG-AUTO-TREE-EVIDENCE).
        if (data[id]>13 || data[id]>units-id-3) return false;
        if (data[id] && !data[id+1]) add(data[id+3]);
      } else add(data[id+1]);
    }
    r.start=direct;
  }
  return true;
}

bool evidence(U* p,U words,U n,U units,U rule_ids) {
  if (rule_ids>1 || n>words/32 || units>words-32*n) return false;
  auto* rows=reinterpret_cast<Evidence*>(p);
  const U* data=p+32*n;
  return evidence_rows(rows,n,data,units,rule_ids);
}

// REG-TREE-SUBJECT (tests/wasm-auto-tree.test.mjs). "ne" in the
// string list must NOT hit ne$ when APIs are absent. The separator
// between the two lists is unconditional. Siblings form their own text.
// Read length-prefixed labels once and return only the three masks.
bool semantic_masks(U* p,U words,U n,U dictionary,U units) {
  if (!n || n>words/6 || !dictionary || dictionary>units || units>2*(words-6*n)) return false;
  const auto* data=reinterpret_cast<const C*>(p+6*n);
  Memory mem{reinterpret_cast<uint8_t*>(p+6*n)+2*units,4*(words-6*n)-2*units};
  const U cap=2*dictionary+8;
  Patterns vm{{data,dictionary},mem.take<Inst>(cap),cap,0,false};
  if (!vm.ins) return false;
  Re patterns[2][32];
  U sizes[2]={};
  for (U i=0;i<dictionary;) {
    if (dictionary-i<4 || data[i]>1 || data[i+3]>dictionary-i-4) return false;
    const U group=data[i],id=data[i+1],end=i+4+data[i+3];
    if (id>=32 || id!=sizes[group]++) return false;
    patterns[group][id]=vm.compile(i+4,end,data[i+2]&1);
    if (vm.failed) return false;
    i=end;
  }
  if (!sizes[0] || !sizes[1]) return false;
  auto mask=[&](U group,Text text) {
    U hits=0;
    for (U k=0;k<sizes[group] && !vm.failed;++k)
      if (vm.search(patterns[group][k],text).start!=none) hits|=1u<<k;
    return hits;
  };
  // REG-TREE-MASK-SPANS (tests/wasm-auto-tree.test.mjs). Methods can
  // share siblings despite different direct labels and vice versa.
  // Compare complete length-prefixed spans in immutable UTF-16 storage.
  // A string "a" yields "a ", an API "a" yields " a". Only a previous
  // inference can supply a subject, never an explicit owner mask.
  struct Match { U row, first, length; uint8_t strings; bool infer; };
  Match own_cache[128]={}, sibling_cache[128]={};
  auto lookup=[&](Match* cache,U i,U start,U length,U strings,bool infer) -> const U* {
    if (!length) return nullptr;
    U hash=strings;
    for (U k=start;k<start+length;++k) hash=hash*31+data[k];
    auto& hit=cache[hash&127];
    if (hit.infer==infer && hit.strings==strings &&
        eq({data+start,length},{data+hit.first,hit.length})) return p+6*hit.row;
    hit={i,start,length,static_cast<uint8_t>(strings),infer};
    return nullptr;
  };
  U pos=dictionary;
  for (U i=0;i<n;++i) {
    auto* row=p+6*i;
    if (row[0]>16 || row[1]>16 || row[2]>12) return false;
    const U direct=row[0]+row[1], total=direct+row[2];
    U lengths[2]={1,0}, offset=pos;
    for (U k=0;k<total;++k) {
      if (pos>=units || data[pos]>units-pos-1) return false;
      lengths[k>=direct]+=data[pos]+1;
      pos+=data[pos]+1;
    }
    const U* own_hit=lookup(own_cache,i,offset,lengths[0]-1,row[0],row[3]==none);
    const U* sibling_hit=lookup(sibling_cache,i,pos-lengths[1],lengths[1],0,false);
    Memory scratch=mem;
    Writer own{scratch.take<C>(lengths[0])}, siblings{scratch.take<C>(lengths[1])};
    if (!own.p || !siblings.p) return false;
    // Reserve both buffers even on hits. A longer sibling list leaves
    // less space for subject tokenization than the previous row did.
    const U count=sibling_hit ? direct : total;
    for (U k=0;k<count;++k) {
      auto& dest=k<direct?own:siblings;
      if ((k<direct && (k || !row[0])) || k>direct) dest.p[dest.used++]=' ';
      const U len=data[offset++];
      dest.add({data+offset,len});
      offset+=len;
    }
    if (!row[1]) own.p[own.used++]=' ';
    if (own.used>65535 || siblings.used>65535) return false;
    row[4]=own_hit ? own_hit[4] : direct?mask(0,{own.p,own.used}):0;
    row[5]=sibling_hit ? sibling_hit[5] : row[2]?mask(0,{siblings.p,siblings.used}):0;
    if (row[3]==none) {
      row[3]=0;
      if (direct) {
        Writer subject_text{scratch.take<C>(2*own.used)};
        if (!subject_text.p) return false;
        if (own_hit) row[3]=own_hit[3];
        else {
          tokenize({own.p,own.used},subject_text,true);
          if (subject_text.used>65535) return false;
          row[3]=mask(1,{subject_text.p,subject_text.used});
        }
      }
    }
    if (vm.failed) return false;
  }
  return pos==units;
}

// REG-TREE-CARDS (tests/wasm-auto-tree.test.mjs). A shared class pool
// may reference the same text from many rows. Keep the 240k *expanded*
// UTF-16 limit of op 33 even when all offsets alias one short packet.
// Header: totals[3], used, n x (six evidence words + ten proof inputs),
// marker/span table, then the dictionary and length-prefixed labels.
bool semantic_cards(U* p,U words,U n,U count,U units) {
  // REG-TREE-CARD-WIRE: preserve the wide ABI for existing callers.
  // The compact header contains offsets, four byte counts, proof flags
  // and a full subject mask (bit 31 remains a valid dictionary match).
  const bool compact=units>>31;
  const bool shared=(units>>30)==3;
  const bool spans=(units>>29)==7;
  if (!compact && units>>30) return false;
  units&=spans?0x1fffffff:0x3fffffff;
  const U width=spans?2:shared?4:compact?5:16;
  if (!n || n>1024 || words<4+width*n || !count || count>words-4-width*n) return false;
  const U head=4+width*n+count;
  if (units>2*(words-head)) return false;
  const U* data=p+4+width*n;
  const U dictionary=data[0];
  if ((!dictionary && (!spans || units)) || dictionary>units || dictionary>240000) return false;
  const auto* text=reinterpret_cast<const C*>(p+head);
  // Results can extend past a compact input (many identical rows).
  // Keep live evidence and proof arrays beyond the largest result.
  U offset=head+(units+1)/2;
  if (offset<4+34*n) offset=4+34*n;
  if (offset>words) return false;
  Memory mem{reinterpret_cast<uint8_t*>(p+offset),4*(words-offset)};
  auto* rows=mem.take<Evidence>(n);
  auto* totals=mem.take<U>(4+24*n);
  auto* masks=mem.take<U>(6*n);
  if (!rows || !totals || !masks) return false;
  for (U i=0;i<n;++i) {
    const U* r=p+4+width*i;
    if (spans) {
      // REG-TREE-CARD-SPANS (tests/wasm-auto-tree.test.mjs). A plain
      // owner needs no list. A list at offset 2 would borrow the
      // dictionary length as its owner, so require both prefix words
      // after data[0] before looking behind the span.
      const U lists=r[1]>>24;
      if (lists>1 || (lists && (r[0]<3 || r[0]>count))) return false;
      const U owner=lists?data[r[0]-2]:r[0], sizes=lists?data[r[0]-1]:0;
      if (sizes>>24 || (lists && !sizes)) return false;
      // evidence_rows resets both counts before appending. The 24
      // unused sibling/type slots need no initialization.
      auto& e=rows[i];
      e.start=lists?r[0]:0;
      e.owner=owner;
      e.hints=sizes&255;
      e.strings=(sizes>>8)&255;
      e.apis=sizes>>16;
      e.pool=0;
    } else if (compact) {
      const U sizes=r[2];
      if (r[3]>>24 || (shared && sizes>>24)) return false;
      rows[i]={r[0],r[1],sizes&255,(sizes>>8)&255,(sizes>>16)&255,sizes>>24,0,0,{},{}};
    } else rows[i]={r[0],r[1],r[2],r[3],r[4],r[5],0,0,{},{}};
  }
  if (!evidence_rows(rows,n,data,count,1,shared)) return false;

  auto* packed=reinterpret_cast<C*>(masks+6*n);
  const U cap=mem.left/2<240000 ? mem.left/2 : 240000;
  if (dictionary>cap) return false;
  for (U i=0;i<dictionary;++i) packed[i]=text[i];
  U used=dictionary;
  for (U i=0;dictionary && i<n;++i) {
    const auto& e=rows[i];
    const U* r=p+4+width*i;
    U* mask=masks+6*i;
    mask[0]=e.strings; mask[1]=e.apis; mask[2]=e.siblings;
    mask[3]=shared ? (e.owner ? data[e.owner-2] : none) : r[compact?4:13];
    const U direct=e.strings+e.apis;
    for (U j=0;j<direct+e.siblings;++j) {
      const U id=j<direct ? data[r[0]+e.hints+j] : e.sibling[j-direct];
      // evidence_rows validated the marker span. Its extra word points
      // to a length-prefixed label outside the rule dictionary.
      if (!id || id+3+data[id]>=count) return false;
      const U start=data[id+3+data[id]];
      if (start<dictionary || start>=units) return false;
      const U len=1+text[start];
      if (len>units-start || len>cap-used) return false;
      for (U k=0;k<len;++k) packed[used++]=text[start+k];
    }
  }
  if (dictionary && !semantic_masks(masks,6*n+mem.left/4,n,dictionary,used)) return false;

  for (U j=0;j<4;++j) totals[j]=p[j];
  auto* proofs=reinterpret_cast<Proof*>(totals+4);
  U blank[6]={};
  for (U i=0;i<n;++i) {
    const U* r=p+4+width*i;
    const auto& e=rows[i];
    const U* mask=masks+6*i;
    if (!dictionary) {
      // REG-TREE-CARD-SPANS. A page without text skips the matcher,
      // but shared owner subjects still matter. As in semantic_masks,
      // the sentinel with no direct text resolves to an empty mask.
      if (e.strings || e.apis || e.siblings) return false;
      const U subject=e.owner?data[e.owner-2]:none;
      blank[3]=subject==none?0:subject;
      mask=blank;
    }
    if (compact) {
      const U f=spans?(r[1]&0xffffff):r[3];
      proofs[i]={e.owner,f&255,(f>>8)&255,(f>>16)&1,e.strings,e.apis,e.types,(f>>17)&1,
                 (f>>18)&1,(f>>19)&1,(f>>20)&3,e.siblings,mask[5],mask[4],mask[3],(f>>22)&1,
                 0,0,0,0,e.start,0,0,f>>23};
    } else proofs[i]={e.owner,r[6],r[7],r[8],e.strings,e.apis,e.types,r[9],
               r[10],r[11],r[12],e.siblings,mask[5],mask[4],mask[3],r[14],
               0,0,0,0,e.start,0,0,r[15]};
  }
  if (!decide(totals,4+24*n,n)) return false;
  // All inputs are consumed. Return no unused handle slots.
  for (U j=0;j<3;++j) p[j]=totals[j];
  U at=4;
  for (U i=0;i<n;++i) {
    const auto& r=proofs[i];
    const auto& e=rows[i];
    if (compact) {
      // The shared wire resolves precedence here. Index zero is data,
      // 1..32 refer to dictionary labels, 33 to the folder, 34 to the
      // owner's literal name when it has no dictionary match.
      U subject_id=r.subject_id;
      if (shared && r.subject_source==2) subject_id=33;
      if (shared && r.subject_source==1 && !subject_id) subject_id=34;
      p[at++]=r.direct | (r.confidence<<2) | (r.first<<4) | (r.second<<8) |
              (r.subject_source<<12) | (r.has_write<<14) | (subject_id<<15) |
              (r.empty_slot<<21) | (e.siblings<<22) | (e.types<<26);
    } else {
      p[at++]=r.direct; p[at++]=r.confidence; p[at++]=r.first; p[at++]=r.second;
      p[at++]=r.subject_source; p[at++]=r.has_write; p[at++]=r.subject_id; p[at++]=r.empty_slot;
      p[at++]=e.siblings; p[at++]=e.types;
    }
    for (U j=0;j<e.siblings;++j) p[at++]=e.sibling[j];
    for (U j=0;j<e.types;++j) p[at++]=e.type[j];
  }
  p[3]=at;
  return true;
}

// A shared-owner dictionary is ordered by the native UTF-16 sorter once
// per batch. Sort its one-based ranks independently within each span,
// dropping blank (rank 0) and repeated owners without cross-row leakage.
bool owner_groups(U* p,U words,U groups,U n) {
  if (groups>words || n>words-groups) return false;
  U* ids=p+groups;
  for (U g=0;g<groups;++g) {
    const U len=p[g];
    if (len>n) return false;
    auto sift=[&](U parent,U end) {
      while (2*parent+1<end) {
        U child=2*parent+1;
        if (child+1<end && ids[child+1]>ids[child]) ++child;
        if (ids[parent]>=ids[child]) break;
        const U tmp=ids[parent]; ids[parent]=ids[child]; ids[child]=tmp;
        parent=child;
      }
    };
    for (U i=len/2;i;) sift(--i,len);
    for (U i=len;i>1;) {
      const U tmp=ids[--i]; ids[i]=ids[0]; ids[0]=tmp;
      sift(0,i);
    }
    U used=0;
    for (U i=0;i<len;++i)
      if (ids[i] && (!used || ids[i]!=ids[used-1])) ids[used++]=ids[i];
    p[g]=used;
    ids+=len;
    n-=len;
  }
  return !n;
}

// REG-TREE-OWNER-SUBJECT (tests/wasm-auto-tree.test.mjs). CoinShop
// has two hits but the first rule wins. Keep intermediate segments and
// tokens native. Only a miss needs a literal and an English identifier.
// [mask, literal length, identifier length] per owner (first word is
// input length), followed by the dictionary, owner spellings and output.
bool owner_subjects(U* p,U words,U n,U dictionary,U units) {
  if (!n || n>8192 || n>words/3 || dictionary<4 || dictionary>units || units>2*(words-3*n)) return false;
  auto* text=reinterpret_cast<C*>(p+3*n);
  if (text[0] || text[1] || text[2] || text[3]>dictionary-4) return false;
  Text generic{text+4,text[3]};
  Memory mem{reinterpret_cast<uint8_t*>(text+units),4*(words-3*n)-2*units};
  const U cap=2*dictionary+8;
  Patterns vm{{text,dictionary},mem.take<Inst>(cap),cap,0,false};
  if (!vm.ins) return false;
  U count=0;
  Re rules[32];
  for (U at=4+generic.n;at<dictionary;) {
    if (dictionary-at<4 || count>=32 || text[at]!=1 || text[at+1]!=count ||
        text[at+2]>1 || text[at+3]>dictionary-at-4) return false;
    const U end=at+4+text[at+3];
    rules[count++]=vm.compile(at+4,end,text[at+2]);
    if (vm.failed) return false;
    at=end;
  }
  if (!count) return false;
  // The Obj prefix on "2" can add three units. Never alias the VM,
  // even on a forged input with a truncated output area.
  const U bound=2*(units-dictionary)+3*n;
  Writer output{mem.take<C>(bound)};
  if (!output.p) return false;
  U at=dictionary;
  for (U i=0;i<n;++i) {
    U* row=p+3*i;
    const U len=row[0];
    if (len>65535 || len>units-at) return false;
    const Text part=subject({text+at,len},generic);
    at+=len;
    Memory scratch=mem;
    Writer tokens{scratch.take<C>(2*part.n)};
    if (!tokens.p) return false;
    tokenize(part,tokens,true);
    if (tokens.used>65535) return false;
    row[0]=row[1]=row[2]=0;
    for (U j=0;j<count;++j) {
      const auto hit=vm.search(rules[j],{tokens.p,tokens.used});
      if (vm.failed) return false;
      if (hit.start!=none) { row[0]=1u<<j; break; }
    }
    if (!row[0]) {
      row[1]=part.n;
      output.add(part);
      Writer name{output.p+output.used};
      identifier(part,name);
      output.used+=name.used;
      row[2]=name.used;
    }
  }
  if (at!=units) return false;
  for (U i=0;i<output.used;++i) text[i]=output.p[i];
  return true;
}

// Sparse lexicon hits can straddle scan windows. Accumulate in the
// existing output column so repeated matches never cancel one another.
bool match_masks(U* p,U words,U n,U hits) {
  if (n>words || hits>(words-n)/2) return false;
  const U* pairs=p+n;
  for (U i=0;i<hits;++i) {
    const U key=pairs[2*i], id=pairs[2*i+1];
    if (key>=n || id>=32) return false;
    p[key]|=1u<<id;
  }
  return true;
}

// The first scoring layer admits role, path and helper folders. Class
// sources and unclassified addresses enter through their own queues.
bool folder_queue(U* p,U words,U n) {
  if (n>words/2) return false;
  for (U i=0;i<n;++i) {
    const U source=p[2*i], special=p[2*i+1];
    p[i]=!special && !(source>=1 && source<=3) && source!=7;
  }
  return true;
}

U address_hash(const U* key) {
  U h=(key[0]*0x9e3779b9u)^(key[1]*0x85ebca6bu);
  h^=h>>16; h*=0x7feb352du;
  return h^(h>>15);
}

// REG-TREE-SYMBOL-CURSOR. Unlike the canonical typed index, plain
// arrays historically use a bidirectional cursor, even when unordered.
// A renamed function does not move it. Restart a boundary query with
// both neighbors present, so duplicates spanning a page keep first hit.
bool symbol_cursor(U* p,U words,U n,U m,bool typed) {
  const auto size=4ull+3ull*m+(m&1)+2ull*n;
  if (typed ? size+m+n!=words : size>words) return false;
  const U base=p[0], total=p[1];
  if (base>total || n>total-base || p[2]<base || p[2]>base+n || p[3]>m) return false;
  U pos=p[2]-base;
  auto* hits=p+4;
  const auto* funcs=reinterpret_cast<const V*>(hits+m+(m&1));
  const V* keys=funcs+m;
  // REG-TREE-STRING-CURSOR (tests/wasm-auto-tree.test.mjs). "10" is
  // before "2", but 10n is after "2". Only pairs of string operands
  // compare by UTF-16 rank. Raw type and spelling must match for a hit.
  const auto* types=reinterpret_cast<const U*>(keys+n);
  for (U& i=p[3];i<m;++i) {
    if (hits[i]) { hits[i]=0; continue; }
    const V va=funcs[i];
    const U type=typed ? types[i] : 0;
    const auto less=[&](U k) {
      if (type>=2 && types[m+k]>=2) return types[m+k]<type;
      return keys[k]<va;
    };
    while (pos && !less(pos-1)) --pos;
    if (!pos && base) break;
    while (pos<n && less(pos)) ++pos;
    if (pos==n && base+n<total) break;
    hits[i]=pos<n && keys[pos]==va && (!typed || types[m+pos]==type) ? base+pos+1 : 0;
  }
  p[2]=base+pos;
  return true;
}

constexpr U queue_sources[]={4,1,2,3,5,6,7,8,9,10,11,12,13};

void expand_addresses(U* keys,U count,U high) {
  for (U i=count;i;--i) {
    keys[2*i-1]=high;
    keys[2*i-2]=keys[i-1];
  }
}

// REG-TREE-SNAPSHOT-JOIN (tests/wasm-auto-tree.test.mjs). A lazy key
// repeated in the function tail must keep its first slot and consume
// budget only once. Keep indices into the immutable VA column instead
// of copying VAs into hash slots. Reclaim probes in place as hits.
// [prior, lazy begin, lazy end, limit], VAs, probes, n handles, slots.
bool address_snapshot(U* p,U words,U n,U m,U mode) {
  if (mode<32 || (mode>34 && mode!=37 && mode!=38 && mode!=40 && mode!=41)) return false;
  const bool joined=mode==41, compact=mode==40 || joined, folders=mode==38;
  const U head=compact?12:mode==37?10:4;
  if (words<head || !n || n>(words-head)/3 || m>(words-head-3*n)/2) return false;
  // REG-TREE-FOLDER-COLUMNS (tests/wasm-auto-tree.test.mjs). Leave
  // every probe VA intact for locality. A forged folder count must
  // never push the payload or slot table past the end of the lease.
  const U tail=words-head-3*n-2*m, padded=m+(m&1);
  if (folders && (tail<padded || !p[0] || p[0]>(tail-padded)/3 || p[1] || p[2] || p[3]!=none))
    return false;
  const U extra=folders?padded+3*p[0]:0, slots=tail-extra;
  const U prior=folders?0:p[0], begin=p[1], end=p[2], limit=p[3];
  if (folders) mode=33;
  if (slots<16 || (slots&(slots-1)) || (n<limit?n:limit)>slots-slots/8 ||
      prior>begin || begin>end || end>n || prior>limit) return false;
  // REG-TREE-QUEUE-PREFIX (tests/wasm-auto-tree.test.mjs). A later
  // function page can repeat a lazy VA from the first page. Restore
  // its full key before probing. A zero high word is also a valid page.
  if (compact) {
    if (joined) {
      if (prior || !m || (p[10]!=0 && p[10]!=2)) return false;
      if (p[10]) expand_addresses(p+head,n+m,p[11]);
    } else {
      if (m || p[10]>1 || (p[10] && !prior)) return false;
      if (p[10]) expand_addresses(p+head,prior,p[11]);
    }
  }
  // REG-TREE-QUEUE-COLUMNS (tests/wasm-auto-tree.test.mjs). A key
  // first seen in RMW can also have strings and callers. Merge all six
  // sources before compacting, rejecting spans that reach the lazy rows.
  U ends[6]{}, source=0, prefix=0;
  if (mode==37 || compact) {
    if (!compact && (prior || m)) return false;
    for (U j=0;j<6;++j) {
      const U count=p[3+queue_sources[j]];
      if (count>n-prefix) return false;
      prefix+=count;
      ends[j]=prefix;
    }
    if ((prior && prefix) || prefix>limit || (begin!=end && prefix>begin)) return false;
  }
  const U* keys=p+head;
  U* probes=p+head+2*n;
  U* handles=probes+2*m+extra;
  U* hits=folders?probes+2*m:probes;
  U* table=handles+n;
  for (U i=0;i<slots;++i) table[i]=0;
  U used=0, eager=0, lazy=0;
  for (U i=0;i<n+m;++i) {
    const U* key=keys+2*i;
    U h=address_hash(key);
    const U step=(h>>16)|1;
    while (table[h&(slots-1)]) {
      const U* row=keys+2*(table[h&(slots-1)]-1);
      if (row[0]==key[0] && row[1]==key[1]) break;
      h+=step;
    }
    U& index=table[h&(slots-1)];
    if (i<n && !index && used<limit) {
      if (mode==33 && (!handles[i] || (folders && handles[i]>=p[0]))) return false;
      index=i+1;
      ++used;
      if (mode>=34 && i>=prefix && i>=prior) {
        if (i>=begin && i<end) handles[n-(end-begin)+lazy++]=i;
        else handles[eager++]=i;
      }
    }
    // REG-TREE-QUEUE-PREFIX. Duplicate prior rows could reserve more
    // output slots than the limit permits. The persisted set is unique.
    if (compact && i<prior && p[10] && index!=i+1) return false;
    if (i<prefix) {
      // prefix <= limit guarantees a nonzero first occurrence. All
      // indices fit in 20 bits under the 8 MiB limit. Keep them one
      // based until compaction so zero marks a duplicate.
      handles[i]=index==i+1 ? i+1 : 0;
      while (i>=ends[source]) ++source;
      handles[index-1]|=1u<<(19+queue_sources[source]);
      if (i+1==prefix) {
        for (U j=0;j<prefix;++j) if (handles[j]) handles[eager++]=handles[j]-1;
      }
    }
    if (i>=n) hits[i-n]=mode==33 && index ? handles[index-1] : index;
    else if (mode==32) handles[i]=index;
  }
  if (compact) {
    // The hash table is dead. Reuse its first occupied-count words
    // for an immutable low-half column. Equal lows at 3 and 2^32+3
    // must never alias: a mixed prefix stays in the full u64 layout.
    const U high=keys[1], split=n-(end-begin);
    // A full, live host prefix can change between calls. Keep it
    // uncompressed if it no longer has distinct keys.
    p[2]=used==prior+eager+lazy && (eager || lazy);
    p[3]=high;
    for (U i=0;p[2] && i<used;++i) {
      U id=i;
      if (i>=prior) {
        const U row=i-prior;
        id=handles[row<eager?row:split+(row-eager)]&0xfffff;
      }
      if (keys[2*id+1]!=high) { p[2]=0; break; }
      table[i]=keys[2*id];
    }
  }
  if (joined) {
    // REG-TREE-QUEUE-METADATA (tests/wasm-auto-tree.test.mjs). The
    // first card may originate in RMW and have a later metadata hit.
    // Only after all probing and prefix reads can the dead key column
    // hold those hits. Reverse scatter keeps the first metadata row.
    U* rows=p+head;
    for (U i=0;i<n;++i) rows[i]=0;
    // An eager tail can follow the first packet. Only if every
    // metadata VA already matched is that tail known to be disjoint.
    p[4]=1;
    for (U i=m;i;--i) {
      if (hits[i-1]) rows[hits[i-1]-1]=i;
      else p[4]=0;
    }
    // Eager key indices strictly increase, so this cannot overwrite a
    // later source. Missing metadata returns zero, lazy rows stay lazy.
    for (U i=0;i<eager;++i) rows[i]=rows[handles[i]&0xfffff];
  }
  p[0]=eager;
  p[1]=lazy;
  return true;
}

// REG-TREE-QUEUE-METADATA (tests/wasm-auto-tree.test.mjs). In
// [xref A, unified B, unified A, unified B], metadata must visit A,B,
// the queue B,A, and B must select the final reference. Project all
// three views from one canonical-index pass, reusing the consumed VAs.
bool method_columns(U* p,U words,U n,U m) {
  if (words<4 || m || n>(words-4)/3) return false;
  if (!p[3]) {
    expand_addresses(p+4,n,p[0]);
    p[0]=0;
    p[3]=none;
  }
  if (p[0] || p[3]!=none) return false;
  const U begin=p[1], end=p[2];
  if (!address_snapshot(p,words,n,0,32)) return false;
  U* refs=p+4;
  U* methods=refs+n;
  U* first=methods+n;
  for (U i=0;i<n;++i) refs[i]=0;
  U distinct=0, used=0;
  for (U i=begin;i<end;++i) {
    U& ref=refs[first[i]-1];
    if (!ref) methods[distinct++]=i-begin;
    ref=i-begin+1;
  }
  for (U i=0;i<n;++i) if (first[i]==i+1) {
    refs[used]=refs[i];
    first[used++]=i;
  }
  p[0]=used;
  p[1]=distinct;
  return true;
}

// REG-TREE-OWNER-COLUMNS (tests/wasm-auto-tree.test.mjs). A callee
// can be reached through a duplicate node, but only its first row owns
// the label. Probe the sparse metadata once. Reclaim the VA column as
// the two input columns of incoming_owners without spilling the aliases.
bool owner_columns(U* p,U words,U n,U m) {
  if (words<4 || m>words-4 || p[0] || p[1] || p[2] || p[3]!=none ||
      !address_snapshot(p,words-m,n,m,32)) return false;
  const U* hits=p+4+2*n;
  const U* indices=hits+2*m;
  const U* names=p+words-m;
  for (U i=0;i<n;++i) {
    p[i]=indices[i]-1;
    p[n+i]=0;
  }
  for (U i=0;i<m;++i) if (hits[i]) p[n+hits[i]-1]=names[i];
  return true;
}

// REG-TREE-STREAM (tests/wasm-auto-tree.test.mjs). The first occurrence
// owns the handle, even when a lazy VA reappears in a later function list.
// Closed tables may only answer lookups. The last table inserts until
// half-full, leaving unmatched rows for the next table. Occupancy is the
// nonzero payload, so both 0 and UINT64_MAX are valid keys.
bool address_stream(U* p,U words,U n,U slots,U lookup) {
  // REG-TREE-DENSE-JOIN (tests/wasm-auto-tree.test.mjs): keep a full
  // 194912-node join in one page, including aliases after row 131072.
  // Only columnar packets may opt in. The odd probe step permutes a
  // power-of-two table. Reserve at least 1/8 of the slots for misses.
  const bool dense=lookup&16;
  lookup&=~16u;
  const U capacity=dense?slots-slots/8:slots/2;
  if (words<4 || n>(words-4)/4 || slots<2 || (slots&(slots-1)) ||
      slots>(words-4-4*n)/3 || p[0]>capacity || p[1]>p[2] ||
      (dense && (slots<16 || !(lookup&2)))) return false;
  // REG-TREE-ORDINAL: a wrapped proposal would equal the empty sentinel.
  // Flags 6/14 derive one-based payloads from the packet's starting index.
  // Flag 14 also returns just the new indices, in original input order.
  const bool ordinal=lookup==6 || lookup==14, compact=lookup==14;
  const U base=p[3];
  if (ordinal ? n>none-base : lookup>3) return false;
  // Columnar packets let the bridge transfer native typed arrays directly.
  // The table and collision/overflow rules are identical for both layouts.
  const bool columns=lookup&2;
  lookup&=1;
  U* table=p+4+4*n;
  p[3]=0;
  for (U i=0;i<n;++i) {
    auto* r=p+4+(columns?2:4)*i;
    U& proposal=columns?p[4+2*n+i]:r[2];
    U& canonical=columns?p[4+3*n+i]:r[3];
    if (canonical) continue;
    if (ordinal) proposal=base+i+1;
    // Both halves participate; page alignment is common for binary data.
    U h=address_hash(r);
    const U step=(h>>16)|1;
    for (U probes=0;;++probes,h+=step) {
      if (probes>=slots) return false;
      U* entry=table+3*(h&(slots-1));
      if (entry[2]) {
        if (entry[0]!=r[0] || entry[1]!=r[1]) continue;
        canonical=entry[2]; proposal=0;
      } else if (!lookup && p[1]<p[2]) {
        if (p[0]==capacity) { if (!compact) p[3]=1; break; }
        if (!proposal) return false;
        entry[0]=r[0]; entry[1]=r[1]; entry[2]=canonical=proposal;
        if (compact) p[4+2*n+p[3]++]=i;
        ++p[0]; ++p[1];
      } else if (!lookup) proposal=0;
      break;
    }
  }
  return true;
}

// Queue entries name host iterators. Evidence precedes owner and locality
// maps. Pure unclassified functions consume budget before the final lists.
bool queue_plan(U* p,U words) {
  if (words<16) return false;
  for (U i=0;i<13;++i) p[3+i]=queue_sources[i];
  p[0]=p[0]<p[1] && p[0]<p[2];
  return true;
}

// Each handle carries the class's previously selected prefix. REG-AUTO-POOL:
// late evidence remains eligible until 24 distinct nonempty labels are seen.
bool pools(U* p,U words,U groups,U n) {
  if (groups>words/25 || n>(words-25*groups)/2) return false;
  const U* data=p+25*groups;
  for (U i=0;i<n;++i) {
    U key=data[2*i],id=data[2*i+1];
    if (!key || !id) continue;
    if (key>groups) return false;
    U* row=p+25*(key-1);
    if (row[0]>24) return false;
    U j=0;
    while (j<row[0] && row[j+1]!=id) ++j;
    if (j==row[0] && j<24) row[++row[0]]=id;
  }
  return true;
}

// Resolve a route once for each distinct language and class spelling.
// Output 4 requests the shared C++ namespace when no primary is usable.
bool routes(U* p,U words,U n,U depth) {
  if (n>words/4) return false;
  for (U i=0;i<n;++i) {
    auto* r=p+4*i;
    const U flags=r[2];
    const U route=r[0]==3?3:(r[0]==2 || (flags&4))?2:1;
    const bool shared=route==1 && (flags&1) && !(flags&2);
    // An anonymous C++ method is still a known address. Apple methods
    // require a named class in the class list, even when the VA is valid.
    r[0]=route==1 || r[1] || !(flags&8);
    r[2]=depth && r[3]>depth?depth:0;
    r[3]=(flags&2)?0:r[1]?route:shared?4:0;
    r[1]=shared;
  }
  return true;
}

// REG-TREE-CLASS-LISTS (tests/wasm-auto-tree.test.mjs). A complete
// unified method index (64+ entries) must not expand lazy class methods.
// For RTTI even one indexed method is authoritative. Empty classes are
// still visible. A zero-row query tells the host which fields to read.
bool class_lists(U* p,U words,U count,U indexed,U source) {
  if (source>2 || !words || count>words-1) return false;
  const bool skip=source==0?indexed>=64:source==1 && indexed;
  p[0]=skip;
  for (U i=1;i<=count;++i)
    p[i]=p[i]?(skip?0:2):(source==2?0:1);
  return true;
}

// The address join has already resolved each in-scope VA to its first
// claim. Higher tiers win, including locality. A zero output is never
// published. The host restores the original order of winning claims.
bool cluster_claims(U* p,U words,U count,U claims) {
  if (count>words/2) return false;
  for (U i=0;i<count;++i) {
    if (p[count+i]>claims) return false;
    p[i]=p[i]?0:p[count+i];
  }
  return true;
}

// Publication events are recorded only after a Map insertion succeeds.
// Mode 0 rolls up the original per-folder counts before helper placement,
// mode 1 accounts for each role, helper, locality or cluster assignment.
bool tier_counts(U* p,U words,U count,U mode) {
  if (mode>1 || words<6 || count>words-6) return false;
  for (U i=0;i<count;++i) {
    const U event=p[6+i];
    if (!mode) { p[0]+=event; continue; }
    const U tier=event&255,reason=event>>8;
    if (tier<2 || tier>3 || reason>2 || (reason && tier!=3)) return false;
    ++p[tier-1];
    if (reason) ++p[2+reason];
  }
  p[5]=p[3]+p[4];
  return true;
}

// Use the same in-scope sentinel for CSR and ordinary graph adapters.
bool scoped_labels(U* p,U words,U count) {
  if (count>words/2) return false;
  for (U i=0;i<count;++i) if (!p[i] && !p[count+i]) p[i]=none;
  return true;
}

// REG-TREE-ID-WINDOW (tests/wasm-auto-links.test.mjs). A literal
// A/B#1 occupies the first alias of A::B when A/B already exists.
// An all-occupied window requests the next eight public Map keys.
bool folder_suffix(U* p,U words,U first) {
  if (words!=1 || *p>255 || !first || first>0xfffffff8u) return false;
  const U available=255u^*p;
  *p=available ? first+__builtin_ctz(available) : 0;
  return true;
}

// Plan class paths in encounter order. The caller supplies child handles
// from the previous snapshot. This packet's new children are indexed by
// (parent, segment), never by the unescaped display path. REG-TREE-PATHS
// (tests/wasm-auto-tree.test.mjs): A/B and A::B are distinct. When the
// cap is hit, keep the deepest allocated prefix and do not promote it.
bool hierarchy(U* p,U words,U n,U slots,bool ids=false) {
  // Compact packets reuse the prior handle and flags as outputs. Keep
  // the segment and parent live until every alias has been probed.
  const U width=ids ? 4 : 6, handle=ids ? 1 : 4;
  if (words<4 || n>(words-4)/width || slots>words-4-width*n || slots<2*n ||
      (ids && slots!=words-4-width*n) ||
      !slots || (slots&(slots-1)) || !p[0] || p[0]>p[1]) return false;
  const U initial=p[0];
  auto* table=p+4+width*n;
  for (U k=0;k<slots;++k) table[k]=0;
  p[2]=0;
  U parent=0;
  bool capped=false,skip=false;
  for (U i=0;i<n;++i) {
    auto* r=p+4+width*i;
    const U segment=r[0],prior=r[1],flags=r[2];
    const U kind=(flags>>2)&7;
    if (!segment || prior>=initial || flags>63 || kind>5) return false;
    if (flags&1) {
      // REG-TREE-CHAIN. A long path resumes at the last published
      // namespace; a role alternative is eligible only if its module
      // failed to allocate any prefix (tests/wasm-auto-tree.test.mjs).
      skip=(flags&32) && parent;
      if (r[3]>=initial) return false;
      parent=r[3];
      capped=false;
    }
    // In ID mode the first two dictionary handles name the root and
    // the catch-all folder. Only a top-level segment can claim them.
    const bool reserved=ids && !parent && (segment==1 || (segment==2 && kind!=5));
    U& child=r[handle];
    U& action=r[handle+1];
    if (skip) { child=action=0; continue; }
    r[3]=parent;
    child=prior;
    action=0;
    if (!capped && !prior) {
      U h=(segment*0x9e3779b9u)^(parent*0x85ebca6bu);
      h^=h>>16;
      for (U probe=0;;++probe,++h) {
        if (probe>=slots) return false;
        U& key=table[h&(slots-1)];
        if (key) {
          const auto* other=p+4+width*(key-1);
          if (other[0]!=segment || other[3]!=parent) continue;
          child=other[handle];
        } else if (p[0]<p[1]) {
          key=i+1;
          child=p[0]++;
          action=flags&2?(kind?kind:1):kind==4?4:2;
        } else {
          p[2]=1;
          capped=true;
        }
        break;
      }
    }
    // A failed helper must not be published as its owning class.
    if (capped) child=kind==3?0:parent;
    else if (!action && (flags&2) && kind<=1) action=6;
    if (reserved && action && action!=6) action|=8;
    parent=child;
  }
  p[3]=capped;
  return true;
}

bool tree_summary(U* p,U words) {
  if (words<12 || !p[4]) return false;
  p[7]=p[0]?1:p[1]?4:p[2]?5:7;
  p[8]=p[0]?2:p[1]||p[2]?1:0;
  p[9]=p[0]+p[1]+p[2]+p[3];
  p[10]=p[4]-1;
  p[11]=p[5]||p[6];
  return true;
}

// Encode each folder once. A helper votes for its parent and cannot form
// a second helpers/helpers level. Store the locality flags on the same row.
U folder_flags(const Ancestor& node) {
  return U(node.tier1()) | (U(node.synthetic())<<1) | (U(node.reserved!=0)<<2)
       | (U(node.kind==1 || node.kind==2)<<3) | (U(node.kind==1)<<4);
}

bool folders(U* p,U words,U n) {
  if (n>words/8) return false;
  for (U i=0;i<n;++i) {
    U* r=p+8*i;
    r[6]=r[1]==3 ? r[0] : r[5];
    const Ancestor node{r[5],r[1],r[2],r[3],r[4]};
    r[7]=folder_flags(node);
  }
  return true;
}

// REG-TREE-FOLDER-COLUMNS. A class called "helpers" still votes for
// itself. Expand the native vote or identity over its whole membership
// run before the first-VA join. Mode 3 returns one vote per descriptor
// for a sparse helper update or a run larger than a scratch page.
bool folder_columns(U* p,U words,U n,U members,U mode) {
  if (mode>3 || n>words/3 || members!=words-3*n || (mode==3 && members)) return false;
  U used=0;
  for (U i=0;i<n;++i) {
    const U parent=p[3*i], bits=p[3*i+1], value=p[3*i+2];
    if (bits>>18) return false;
    const Ancestor node{i,bits&255,(bits>>8)&255,(bits>>16)&1,bits>>17};
    const U vote=node.kind==3?parent:mode==3?value:i;
    if (mode==3) {
      p[3*i+1]=folder_flags(node);
      p[3*i+2]=vote;
      continue;
    }
    if (value>members-used) return false;
    p[2*i]=parent;
    p[2*i+1]=folder_flags(node);
    for (U j=0;j<value;++j) p[3*n+used++]=mode==2?vote:i;
  }
  return used==members;
}

// REG-TREE-STREAM. Snapshot all labels before publishing any gap. A
// locality result at the end of a block must not anchor the next block.
// Parent indices decrease strictly. Walk both chains from the larger index
// until they meet, carrying unfinished pairs down to the next folder page.
bool common_folder(const U* table,U count,U first,U& a,U& b,U left,U right,U& reason) {
  while (a && b && (a>=first || b>=first)) {
    U& higher=a>b?a:b;
    if (higher-first>=count) return false;
    const U* node=table+2*(higher-first);
    if (node[0]>=higher) return false;
    if (a!=b) { higher=node[0]; continue; }
    if (node[1]&2) { a=b=node[0]; continue; }
    if (!(node[1]&4) && (node[1]&8))
      reason=a==right && b==left && (node[1]&16)?1:2;
    break;
  }
  return true;
}

// REG-TREE-FOLDER-COLUMNS. After the join, the probe VAs, labels
// and compact parent table are adjacent. Mark the original anchors
// once. Only gaps receive reason bits, never another anchor.
bool folder_locality(U* p,U words,U n,U count,bool mark) {
  if (3ull*n+(n&1)+2ull*count!=words) return false;
  const auto* va=reinterpret_cast<const V*>(p);
  U* labels=p+2*n;
  const U* table=labels+n+(n&1);
  constexpr U anchor=1u<<31;
  U prev=none;
  for (U i=0;i<n;++i) {
    const U id=mark?labels[i]:labels[i]&~anchor;
    if (id>=count) return false;
    const bool tier1=table[2*id+1]&1;
    if (mark) {
      if (tier1) labels[i]|=anchor;
      continue;
    }
    if (tier1!=bool(labels[i]&anchor)) return false;
    labels[i]=id;
    if (!tier1) continue;
    if (prev!=none && i-prev>1 && i-prev<=65 && va[i]-va[prev]<=262144) {
      U a=labels[prev],b=id,reason=0;
      if (!common_folder(table,count,0,a,b,a,b,reason)) return false;
      if (reason) for (U j=prev+1;j<i;++j) if (!labels[j]) labels[j]=a|(reason<<30);
    }
    prev=i;
  }
  return true;
}

bool join_locality(U* p,U words,U n,U count,U first) {
  if (n>words/8 || count>(words-8*n)/2 || first>none-count) return false;
  struct Row { V va; U node,flags,left,right,target,reason; };
  auto* rows=reinterpret_cast<Row*>(p);
  const auto* table=p+8*n;
  U prev=none;
  for (U i=0;i<n;++i) {
    auto& row=rows[i];
    if (!(row.flags&1)) continue;
    if (prev!=none && i-prev>1 && i-prev<=65 && row.va-rows[prev].va<=262144) {
      U reason=0;
      if (!common_folder(table,count,first,row.left,row.right,rows[prev].node,row.node,reason)) return false;
      if (reason) for (U j=prev+1;j<i;++j) if (!rows[j].node) {
        rows[j].target=row.left;
        rows[j].reason=reason;
      }
      if (row.left==row.right && row.left>=first) row.left=row.right=0;
    }
    prev=i;
  }
  return true;
}

bool anchors(U* p,U words,U n) {
  if (n>words/8) return false;
  U prior=0;
  for (U i=0;i<n;++i) {
    U* row=p+i*8;
    row[4]=prior;
    row[5]=row[2];
    if (row[3]&1) prior=row[2];
  }
  return true;
}

// Carry one unresolved interval across a sorted run. A duplicate can fill
// an absent end, never replace a valid one. Only the final run may assume
// the default 4 KiB extent. REG-TREE-STREAM.
bool intervals(U* p,U words,U n,U last,U extended) {
  if (extended>1 || words<10 || n>(words-10)/6 ||
      (extended && words-10-6*n<(n+15)/16) || last>1 || p[0]>1+extended) return false;
  // REG-TREE-EXCLUSIVE (wasm-auto-tree.test.mjs). The exclusive top
  // for [2^64-8192,2^64) cannot be narrowed to an absent end. Carry
  // the bound across pages and duplicates until ownership consumes it.
  const U* high=p+10+6*n;
  auto* values=reinterpret_cast<V*>(p+2);
  auto* rows=values+2;
  V start=values[0], end=values[1];
  U written=0;
  for (U i=0;i<n;++i) {
    const V va=rows[3*i], stop=rows[3*i+1], size=rows[3*i+2];
    const U bits=extended ? (high[i/16]>>(2*(i%16)))&3u : 0;
    if (((bits&1) && stop) || ((bits&2) && size)) return false;
    if (p[0] && start>va) return false;
    if (p[0] && start!=va) {
      rows[written++]=start;
      rows[written++]=p[0]==2 ? 0 : end?end:va;
      end=0;
      p[0]=0;
    }
    start=va;
    if (p[0]==2 || end) continue;
    p[0]=1;
    if (bits&1) p[0]=2;
    else if (stop>va) end=stop;
    else if (extended && ((bits&2) || size>~V(0)-va)) {
      // REG-TREE-EXCLUSIVE. Only exactly 2^64 is a valid carry.
      if (va+size!=0) return false;
      p[0]=2;
    }
    else if (size<=~V(0)-va && size) end=va+size;
  }
  if (last && p[0]) {
    rows[written++]=start;
    // REG-TREE-TAIL (tests/wasm-auto-tree.test.mjs): at UINT64_MAX-8,
    // the implicit 4 KiB interval includes UINT64_MAX. The site resolver
    // uses zero for an unrepresentable exclusive bound, never a low VA.
    if (p[0]!=2 && !end && start<=~V(0)-4096) end=start+4096;
    rows[written++]=end;
  }
  values[0]=start; values[1]=end; p[1]=written/2;
  return true;
}

// REG-TREE-RMW (tests/wasm-auto-tree.test.mjs). A late x86 hit can
// clamp an earlier ARM hit. Use the first VA ordinal for both columns,
// applying the previous page's total just once. After the join the VA
// pairs are dead and can hold [first row | clamp bit, count] in order.
bool rmw_snapshot(U* p,U words,U n,U slots,U prior) {
  if (!n || n>131072 || slots>words || prior>1) return false;
  const U end=4+3*n+slots;
  if (end+prior*n+(n+3)/4!=words) return false;
  const U* counts=p+end;
  const auto* clamp=reinterpret_cast<const uint8_t*>(counts+prior*n);
  p[0]=p[1]=p[2]=0;
  p[3]=n;
  if (!address_snapshot(p,end,n,0,32)) return false;
  U* rows=p+4;
  U* handles=rows+2*n;
  U used=0;
  for (U i=0;i<n;++i) {
    if (clamp[i]>(prior?3:1)) return false;
    const U first=handles[i]-1;
    if (first==i) {
      handles[i]=used;
      rows[2*used]=i;
      rows[2*used+1]=prior ? counts[i] : 0;
      ++used;
    }
    const U index=handles[first];
    if (clamp[i]) rows[2*index]|=1u<<31;
    ++rows[2*index+1];
  }
  p[0]=used;
  return true;
}

bool rmw(U* p,U words,U groups,U n) {
  if (groups>words/2 || n>(words-groups*2)/2) return false;
  U* hits=p+groups*2;
  for (U i=0;i<n;++i) {
    const U dst=hits[i*2];
    if (dst>=groups) return false;
    ++p[dst*2];
    p[dst*2+1]|=hits[i*2+1];
  }
  return true;
}
// The class-local view and primary function view are two distinct streams.
// A lower-priority source can fill an empty method name but may not change
// the binding or the vtable slot selected by richer runtime metadata.
struct Method {
  double slot;
  U key, language, named, shared, owners, primary, mask, global;
};
static_assert(sizeof(Method)==40);
struct Binding { U language, named, slot, shared; };
U bind_method(Binding& prev,const Method& r) {
  const bool slot=r.slot>=0 && __builtin_isfinite(r.slot) && __builtin_floor(r.slot)==r.slot;
  const bool replace=r.language>prev.language;
  const bool equal=r.language==prev.language;
  const bool shared=r.shared || r.owners>1;
  U mask=replace ? 1 : 0;
  if (r.named && (replace || !prev.named)) { mask|=2; prev.named=1; }
  if (slot && (replace || (equal && !prev.slot))) { mask|=4; prev.slot=1; }
  if (replace || equal) {
    if (shared || (equal && prev.shared)) mask|=8;
    if (replace || (shared && !prev.shared) || r.owners) mask|=16;
    if (r.owners) mask|=32;
    prev.language=r.language;
    prev.shared=(mask&8)!=0;
  }
  return mask;
}
bool unify(U* p,U words,U n,U count,U compact) {
  if (n>words/10 || count>(words-10*n)/4) return false;
  auto* methods=reinterpret_cast<Method*>(p);
  auto* state=reinterpret_cast<Binding*>(methods+n);
  for (U i=0;i<n;++i) {
    auto& r=methods[i];
    if (r.key>=count) return false;
    if (compact!=2) {
      r.mask=r.primary ? bind_method(state[r.key],r) : 0;
      continue;
    }
    // REG-TREE-RTTI-PAIR. One candidate contributes to both views. Raw
    // RTTI (bit 1) prefers an exact owner match, then an unowned,
    // unshared declaration. A lazy class read has no global side effects.
    if (r.primary>15 || (r.global!=~U{0} && r.global>=count)) return false;
    r.mask=bind_method(state[r.key],r);
    const bool primary=(r.primary&2)
      ? (r.primary&8) || ((r.primary&4) && !r.shared && (r.primary&1))
      : (r.primary&1);
    if (r.global!=~U{0} && primary) r.mask|=bind_method(state[r.global],r)<<8;
  }
  // Consume all overlapping rows before returning just the decisions.
  if (compact) for (U i=0;i<n;++i) p[i]=methods[i].mask;
  return true;
}

struct Backing {
  double slot;
  U owner, shared, owners, vtable, known, flags;
};
bool backing(U* p,U words,U n,U mode) {
  // REG-TREE-BACKING-COLUMNS (tests/wasm-auto-tree.test.mjs). Seven
  // slots require exactly 23 words. Keep the f64 column aligned even
  // for odd counts and reject truncated or wrapped lengths before use.
  if (mode>2 || words<2 || (mode==2 ? words!=2+3ull*n : n>(words-2)/8)) return false;
  auto* rows=reinterpret_cast<Backing*>(p+2);
  for (U i=0;i<n;++i) {
    Backing r{};
    if (mode==2) {
      __builtin_memcpy(&r.slot,p+2+2*i,sizeof(r.slot));
      const U mask=p[2+2*n+i];
      r.owner=mask&1; r.shared=mask&2; r.vtable=mask&4; r.known=mask&8;
      r.owners=mask>>4;
    } else r=rows[i];
    const bool valid=r.slot>=0 && __builtin_isfinite(r.slot) && __builtin_floor(r.slot)==r.slot;
    if (r.owner || r.owners) ++p[0];
    r.flags=(!valid || !r.owner || r.shared || r.owners>1) ? 1 : 0;
    if (r.owner && (!r.known || r.vtable)) r.flags|=2;
    if (r.owner || r.owners) r.flags|=4;
    if (valid) r.flags|=8;
    if (!r.owner || r.shared || r.owners>1) r.flags|=16;
    // The output prefix stays behind both unread columns.
    if (mode) p[1+i]=r.flags;
    else rows[i].flags=r.flags;
  }
  return true;
}

bool summary(U* p,U words,U n) {
  if (words<8 || n>words-8) return false;
  for (U i=0;i<n;++i) if (p[8+i]>=2 && p[8+i]<=4) ++p[p[8+i]];
  p[0]=!p[1];
  p[5]=200000;
  return true;
}
bool allow(U* p,U words,U n) {
  if (words<8 || n>words-8) return false;
  p[4]=p[0] && p[0]<=2 && !p[1] && n && n<=400;
  p[5]=p[2] || (p[3] && p[3]<=3);
  for (U i=0;i<n;++i) if (p[8+i]!=3) p[4]=0;
  return true;
}

// References are handles into the query's token dictionary. Count each
// matching token once and exclude every token present in the owner.
bool hits(U* p,U words,U n,U units,U membership) {
  if (n>words/4 || units>words-4*n) return false;
  const U* terms=p+4*n;
  for (U i=0;i<n;++i) {
    auto* r=p+4*i;
    if (r[0]>units || r[1]>units-r[0] || r[2]>units-r[0]-r[1]) return false;
    r[3]=0;
    const U* t=terms+r[0];
    for (U j=r[1];j<r[1]+r[2];++j) {
      if (!t[j]) continue;
      if (membership) { r[3]=1; break; }
      U k=0;
      while (k<j && t[k]!=t[j]) ++k;
      if (k==j) ++r[3];
    }
  }
  return true;
}

struct Candidate {
  U index, object, class_hits, conflict, start, len, name, dtor;
  double score;
};
struct Context {
  U function, method, hits, roles, count, incomplete;
};
bool preference(U* p,U words,U n,U edges,U keys) {
  if (n>400 || edges>64*n || keys>edges || words<4+10*n+6*edges+keys) return false;
  auto* rows=reinterpret_cast<Candidate*>(p+4);
  auto* ctx=reinterpret_cast<Context*>(rows+n);
  U* counts=reinterpret_cast<U*>(ctx+edges);
  for (U i=0;i<keys;++i) counts[i]=0;
  for (U i=0;i<edges;++i) {
    if (ctx[i].function>=keys) return false;
    ++counts[ctx[i].function];
  }
  for (U i=0;i<n;++i) {
    auto& r=rows[i];
    if (r.start>edges || r.len>64 || r.len>edges-r.start) return false;
    r.index=i;
    r.score=0;
    if (!p[0] || r.conflict) r.object=0;
    if (r.conflict) continue;
    double getter=0,setter=0,other=0;
    for (U j=0;j<r.len;++j) {
      const auto& entry=ctx[r.start+j];
      const auto degree=counts[entry.function];
      const double dilution=degree>3 ? 1. / __builtin_sqrt(degree / 2.) : 1.;
      const bool ctor=r.name && (entry.method==r.name || entry.method==r.dtor);
      const double value=4.*entry.hits*dilution*(ctor?.35:1.);
      if ((entry.roles&1) || ((entry.roles&2) && entry.count==1 && !entry.incomplete)) {
        if (2*value>getter) getter=2*value;
      } else if (!ctor && (entry.roles&~3u)) {
        const double x=value*(p[1]?2.2:1.6);
        if (x>setter) setter=x;
      } else if (value>other) other=value;
    }
    const double best=getter>setter?getter:setter;
    r.score=2.*r.class_hits+(best>other?best:other)+(getter<setter?getter:setter)*.45;
  }
  for (U i=1;i<n;++i) {
    const auto key=rows[i];
    U j=i;
    while (j && (rows[j-1].object<key.object || (rows[j-1].object==key.object && rows[j-1].score<key.score))) {
      rows[j]=rows[j-1]; --j;
    }
    rows[j]=key;
  }
  p[2]=n && (rows[0].score>0 || rows[0].object);
  p[3]=n && (n==1 || rows[0].score>rows[1].score ||
             (p[0] && rows[0].score==rows[1].score && rows[0].object>rows[1].object));
  return true;
}
} // namespace

extern "C" HEX_WASM_EXPORT("hex_auto_tree")
int32_t hex_auto_tree(uint32_t* ptr,uint32_t bytes,uint32_t op,uint32_t n,uint32_t m,uint32_t flags) {
  using namespace hex::preset;
  const auto addr=reinterpret_cast<uintptr_t>(ptr);
  // REG-CSR-INCOMING: only the graph and snapshot column layouts may
  // use the full 8 MiB lease. Variable-width commands retain 4 MiB.
  const bool snapshot=op==25 && ((flags>=32 && flags<=34) || (flags>=37 && flags<=42));
  const U cap=(op==47 || op==48 || snapshot) ? 8388608u : 4194304u;
  if (!ptr || (addr&7) || !bytes || (bytes&3) || bytes>cap) return -1;
#if defined(HEX_UNIFIED_WASM)
  auto* a=hex::runtime::shared_scratch_arena();
  const auto base=reinterpret_cast<uintptr_t>(a->base());
  if (addr<base || bytes>a->used() || addr-base>a->used()-bytes) return -1;
#elif defined(__wasm__)
  if (uint64_t(addr)+bytes>uint64_t(__builtin_wasm_memory_size(0))*65536u) return -1;
#endif
  const U words=bytes/4;
  bool ok=false;
  switch (op) {
    case 1: ok=transform(ptr,words,n,m,flags); break;
    case 2: ok=classify(ptr,words,n,m); break;
    case 3: ok=vote(ptr,words,n,m,flags); break;
    case 4: ok=locality(ptr,words,n,m); break;
    case 5: ok=common(ptr,words,n); break;
    case 6: ok=counts(ptr,words,n); break;
    case 7: ok=policy(ptr,words); break;
    case 8: ok=metadata(ptr,words,n); break;
    case 9: ok=decide(ptr,words,n); break;
    case 10: ok=unique_labels(ptr,words,n,m,flags); break;
    case 11: ok=caller_owners(ptr,words,n,m); break;
    case 51: ok=!flags && caller_runs(ptr,words,n,m); break;
    case 12: ok=rmw(ptr,words,n,m); break;
    case 50: ok=rmw_snapshot(ptr,words,n,m,flags); break;
    case 13: ok=flags<=2 && unify(ptr,words,n,m,flags); break;
    case 14: ok=backing(ptr,words,n,flags); break;
    case 15: ok=summary(ptr,words,n); break;
    case 16: ok=allow(ptr,words,n); break;
    case 17: ok=hits(ptr,words,n,m,flags); break;
    case 18: ok=preference(ptr,words,n,m,flags); break;
    case 19: ok=merge_names(ptr,words,n,m,flags); break;
    case 47: ok=!flags && incoming_votes(ptr,words,n,m); break;
    case 48: ok=!flags && incoming_owners(ptr,words,n,m); break;
    case 20: ok=csr_vote(ptr,words,n,m,flags); break;
    case 21: ok=csr_owners(ptr,words,n,m,flags); break;
    case 22: ok=evidence(ptr,words,n,m,flags); break;
    case 23: ok=flags ? owner_subjects(ptr,words,n,m,flags) : match_masks(ptr,words,n,m); break;
    case 24: ok=folder_queue(ptr,words,n); break;
    case 25: ok=(flags==35 || flags==36) ? symbol_cursor(ptr,words,n,m,flags==36)
                         : flags==39 ? owner_columns(ptr,words,n,m)
                         : flags==42 ? method_columns(ptr,words,n,m)
                         : snapshot ? address_snapshot(ptr,words,n,m,flags)
                         : address_stream(ptr,words,n,m,flags); break;
    case 26: ok=queue_plan(ptr,words); break;
    case 27: ok=pools(ptr,words,n,m); break;
    case 28: ok=routes(ptr,words,n,m); break;
    case 29: ok=flags?folder_columns(ptr,words,n,m,flags):folders(ptr,words,n); break;
    case 30: ok=flags==none?folder_locality(ptr,words,n,m,true):anchors(ptr,words,n); break;
    case 31: ok=flags==none?folder_locality(ptr,words,n,m,false):join_locality(ptr,words,n,m,flags); break;
    case 32: ok=intervals(ptr,words,n,flags,m); break;
    case 33: ok=semantic_masks(ptr,words,n,m,flags); break;
    case 34: ok=owner_groups(ptr,words,n,m); break;
    case 35: ok=flags<=1 && hierarchy(ptr,words,n,m,flags); break;
    case 49: ok=!m && !flags && folder_suffix(ptr,words,n); break;
    case 36: ok=tree_summary(ptr,words); break;
    case 37: ok=class_lists(ptr,words,n,m,flags); break;
    case 38: ok=cluster_claims(ptr,words,n,m); break;
    case 39: ok=tier_counts(ptr,words,n,m); break;
    case 40: ok=scoped_labels(ptr,words,n); break;
    case 41: ok=semantic_cards(ptr,words,n,m,flags); break;
    case 42: ok=flags<=1 && metadata_packet(ptr,words,n,m,flags); break;
    case 43: ok=shared_paths(ptr,words,n,m,flags); break;
  }
  return ok ? 0 : -1;
}
