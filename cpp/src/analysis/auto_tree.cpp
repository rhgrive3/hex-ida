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
        if (!listed(part,generic)) best=part;
      }
      if (!use_dot) ++i;
      start=i+1;
    }
  }
  return best.n ? best : last;
}

// Each text record owns two output units per input unit and four spare
// units. No data-dependent write can reach another record.
bool transform(U* p, U words, U n, U mode, U limit) {
  if (n>words/2) return false;
  auto* base=reinterpret_cast<C*>(p+2*n);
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
    else if (mode==4 || mode==5) {
      for (U j=0;j<len;++j) {
        const auto c=s[j], prev=j?s[j-1]:C(0);
        if (upper(c) && (lower(prev) || digit(prev) || (mode==5 && upper(prev) && lower(s[j+1])))) out.p[out.used++]=' ';
        out.p[out.used++]=c=='_' || (mode==5 && c=='-') ? ' ' : c;
      }
    } else if (mode==6) out.add(subject(s,dictionary));
    else if (mode==7) {
      for (U j=len;j;) {
        const U end=j;
        while (j && s[j-1]!='/') --j;
        const auto part=s.slice(j,end);
        if (listed(part,dictionary)) { out.add(part); break; }
        if (j) --j;
      }
    } else return false;
    p[2*i+1]=out.used;
    left-=3*len+4; base+=3*len+4;
  }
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

// Caller ids are opaque table keys. Do not give repeated edges extra votes.
bool vote(U* p, U words, U n, U edges) {
  if (n>words/4 || edges>(words-4*n)/2) return false;
  U* data=p+4*n;
  for (U i=0;i<n;++i) {
    auto* row=p+i*4;
    if (row[0]>edges || row[1]>edges-row[0]) return false;
    row[3]=0;
    if (row[2]) continue;
    U from[16], folder[16], used=0, total=0;
    for (U j=0;j<row[1];++j) {
      auto* edge=data+(row[0]+j)*2;
      U pos=0;
      while (pos<used && from[pos]!=edge[0]) ++pos;
      if (pos<used) continue;
      if (used>=16) { total=0; break; }
      from[used++]=edge[0];
      if (edge[1]) folder[total++]=edge[1];
    }
    for (U j=0;j<total;++j) {
      U count=0;
      for (U k=0;k<total;++k) count+=folder[j]==folder[k];
      if (count*5>=total*4) { row[3]=folder[j]; break; }
    }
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
    p[6+i]=__builtin_isfinite(v) && v>0 ? (v>0xffffffff?0xffffffff:U(v)) : defaults[i];
  }
  if (!p[6]) p[6]=1;
  if (!p[7]) p[7]=1;
  p[9]=p[10]?1:p[11]?2:0;
  return true;
}
} // namespace

extern "C" HEX_WASM_EXPORT("hex_auto_tree")
int32_t hex_auto_tree(uint32_t* ptr,uint32_t bytes,uint32_t op,uint32_t n,uint32_t m,uint32_t flags) {
  using namespace hex::preset;
  const auto addr=reinterpret_cast<uintptr_t>(ptr);
  if (!ptr || (addr&7) || !bytes || (bytes&3) || bytes>4*1024*1024) return -1;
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
    case 3: ok=vote(ptr,words,n,m); break;
    case 4: ok=locality(ptr,words,n,m); break;
    case 5: ok=common(ptr,words,n); break;
    case 6: ok=counts(ptr,words,n); break;
    case 7: ok=policy(ptr,words); break;
  }
  return ok ? 0 : -1;
}
