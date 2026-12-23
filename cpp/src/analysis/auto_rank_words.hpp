#pragma once
#include "auto_rank_pattern.hpp"
#include "auto_rank_unicode.hpp"
namespace hex::preset {
struct Buf {
  C* p;
  U n,cap;
  bool* failed;
  Buf(Memory& mem,U size,bool& bad):p(mem.take<C>(size)),n(0),cap(size),failed(&bad) {
    if(!p) { bad=true;cap=0; }
  }
  void put(C c) {
    if(n<cap) p[n++]=c; else *failed=true;
  }
  void append(Text s) {
    for(U i=0;i<s.n;++i) put(s[i]);
  }
  Text text() const { return {p,n}; }
};
inline Text first(Text s) {
  U i=0;
  while(i<s.n && s[i]!=' ') ++i;
  return s.slice(0,i);
}
inline Text tail(Text s) {
  return s.slice(first(s).n+1);
}
inline bool contains(Text s,Text token) {
  while(s.n) {
    if(eq(first(s),token)) return true;
    s=tail(s);
  }
  return false;
}
inline bool linebreak(C c) {
  return c=='\n'||c=='\r'||c==0x2028||c==0x2029;
}
inline Text strip(Text s) {
  U i=0;
  while(s[i]=='_') ++i;
  return s.slice(i);
}
inline U last_scope(Text s) {
  for(U i=s.n;i>=2;--i) if(s[i-1]==':' && s[i-2]==':') return i;
  return 0;
}

struct Callable {
  Text leaf,owner;
  bool is_const,ctor,glue;
};
inline U skip_template(Text s,U i) {
  U depth=1;
  ++i;
  while(i<s.n && depth) {
    const C c=s[i++];
    if(c=='E') --depth;
    else if(in(c,lit(u"INFXJZ"))) ++depth;
    else if(c=='L') {
      if(in(s[i],lit(u"abchijlmstxyfde"))) {
        while(i<s.n && s[i]!='E') ++i;
        if(i==s.n) return none;
        ++i;
      } else ++depth;
    } else if(c=='B' || (c>='1' && c<='9')) {
      if(c!='B') --i;
      U p=i;
      const U len=number(s,p);
      if(len && len<=s.n-p) i=p+len;
      else if(c!='B') i=p;
    } else if(c=='S' || c=='T') {
      U p=i;
      while(upper(s[p])||digit(s[p])) ++p;
      if(s[p]=='_') i=p+1;
      else if(c=='S' && in(s[i],lit(u"tabsoid"))) ++i;
    }
  }
  return depth?none:i;
}
inline Callable callable(Text s) {
  if((s[0]=='+' || s[0]=='-') && s[1]=='[' && s[s.n-1]==']') {
    U i=2;
    while(i<s.n && !space(s[i]) && s[i]!=']') ++i;
    if(i>2 && space(s[i])) {
      Text owner=s.slice(2,i);
      while(space(s[i])) ++i;
      const U start=i;
      while(i<s.n && s[i]!=']') ++i;
      if(i>start && i==s.n-1) {
        Text leaf=s.slice(start,i);
        return {leaf.slice(0,find(leaf,lit(u":"))),owner,false,false,false};
      }
    }
  }
  U i=s[1]=='_'?1:0;
  if(at(s,i,lit(u"_Z"))) {
    for(U j=i;j<s.n;++j) if(linebreak(s[j])) return {strip(s),{},false,false,false};
    i+=2;
    const bool nested=s[i]=='N';
    if(nested) ++i;
    bool cn=s[i]=='K';
    if(cn) ++i;
    if(nested) {
      U p=i;
      while(in(s[p],lit(u"VKrRO"))) ++p;
      bool std=at(s,p,lit(u"St")),ctor=false;
      Text leaf{},owner{};
      while(i<s.n && s[i]!='E') {
        const C c=s[i];
        if(c=='K') { cn=true;++i;continue; }
        if(in(c,lit(u"VrROL"))) { ++i;continue; }
        if(c=='I') { i=skip_template(s,i);continue; }
        if((c=='C' || c=='D') && s[i+1]>='0' && s[i+1]<='5') { ctor=true;i+=2;continue; }
        if(leaf.n && at(s,i,lit(u"aSE"))) { ctor=true;i+=2;continue; }
        if(c=='B') ++i;
        const U size=number(s,i);
        if(!size || size>s.n-i) break;
        if(c!='B') {
          owner=leaf;
          leaf=s.slice(i,i+size);
          if(!owner.n && eq(leaf,lit(u"std"))) std=true;
        }
        i+=size;
      }
      if(leaf.n) return {leaf,owner,cn,ctor,std};
      if(std) return {{},lit(u"std"),cn,false,true};
    } else {
      if(s[i]=='L') ++i;
      const U size=number(s,i);
      if(size && size<=s.n-i) return {s.slice(i,i+size),{},cn,false,false};
    }
  }
  return {strip(s),{},false,false,false};
}

inline bool is_operator(Text t) {
  while(t.n && space(t[t.n-1])) --t.n;
  return t.n>=8 && eq(t.slice(t.n-8),lit(u"operator"));
}
// Ownership of a name differs from the callable's immediate parent.
// Preserve the whole namespace path and the owner of special members.
inline Text owner_of(Text s, Buf& out) {
  if(s[0]=='+' || s[0]=='-') {
    U i=1;
    while(space(s[i])) ++i;
    if(s[i++]=='[') {
      while(space(s[i])) ++i;
      const U begin=i;
      while(i<s.n && !space(s[i]) && s[i]!=']') ++i;
      if(i>begin) return s.slice(begin,i);
    }
  }
  const U prefix=s[1]=='_'?1:0;
  if(at(s,prefix,lit(u"_ZN"))) {
    U i=prefix+3,last=0;
    while(in(s[i],lit(u"rVK"))) ++i;
    if(s[i]=='R'||s[i]=='O') ++i;
    while(i<s.n && s[i]!='E') {
      Text part;
      if(at(s,i,lit(u"St"))) { part=lit(u"std");i+=2; }
      else if(digit(s[i])) {
        U n=number(s,i);
        if(!n || n>s.n-i) return {};
        part=s.slice(i,i+n);
        i+=n;
        while(s[i]=='B') {
          ++i;
          n=number(s,i);
          if(!n || n>s.n-i) return {};
          i+=n;
        }
      } else if(s[i]=='I') {
        i=skip_template(s,i);
        if(i==none) return {};
        continue;
      } else {
        if(contains(lit(u"C1 C2 C3 D0 D1 D2 nw na dl da aw ps ng ad de co pl mi ml dv rm an or eo aS pL mI mL dV rM aN oR eO ls rs lS rS eq ne lt gt le ge ss nt aa oo pp mm cm pm pt cl ix qu cv li"),s.slice(i,i+2))
          || at(s,i,lit(u"CI1")) || at(s,i,lit(u"CI2"))) return out.text();
        break;
      }
      last=out.n;
      if(last) out.append(lit(u"::"));
      out.append(part);
    }
    if(last) return out.text().slice(0,last);
    out.n=0;
  }
  if(!last_scope(s)) return {};
  U angle=0,split=0;
  for(U i=0;i<s.n;++i) {
    if(s[i]=='<') ++angle;
    else if(s[i]=='>' && angle) --angle;
    else if(!angle && s[i]=='(') {
      if(s[i+1]==')' && is_operator(s.slice(0,i))) { ++i;continue; }
      s.n=i;break;
    }
  }
  s=trim(s);
  angle=0;
  for(U i=0;i<s.n;++i) {
    if(s[i]=='<') ++angle;
    else if(s[i]=='>' && angle) --angle;
    else if(!angle && (s[i]==' '||s[i]=='\t') && !is_operator(s.slice(0,i))) split=i+1;
  }
  s=trim(s.slice(split));
  while(s[0]=='*'||s[0]=='&') s=s.slice(1);
  U start=0,last=0;
  angle=0;
  for(U i=0;i<=s.n;++i) {
    if(s[i]=='<') ++angle;
    else if(s[i]=='>' && angle) --angle;
    if(i==s.n || (!angle && s[i]==':' && s[i+1]==':')) {
      const Text part=trim(s.slice(start,i));
      if(part.n) {
        last=out.n;
        if(last) out.append(lit(u"::"));
        out.append(part);
      }
      start=i+2;
      ++i;
    }
  }
  return out.text().slice(0,last);
}

inline bool garbled(Text s) {
  if(s.n<4) return false;
  U broken=0,non=0,bits=0,pua=0,len=0;
  for(U i=0;i<s.n;++i) {
    const C c=s[i];
    if(c<=32 || in(c,lit(u"-/|,;:()[]　、。・，／｜"))) {
      if(pua>=3 && pua*3>=len) return true;
      bits=pua=len=0;
      continue;
    }
    ++len;
    if(c<128) continue;
    ++non;
    if(c>=0xd800 && c<=0xdbff && s[i+1]>=0xdc00 && s[i+1]<=0xdfff) { ++i;continue; }
    if((c>=0xd800 && c<=0xdfff) || c<=0x9f || (c>=0xfdd0 && c<=0xfdef) || c>=0xfffd) ++broken;
    else if(c>=0xe000 && c<=0xf8ff) ++pua;
    else if((c>=0x4e00 && c<=0x9fff)||(c>=0x3400 && c<=0x4dbf)) bits|=1;
    else if(c>=0xac00 && c<=0xd7af) bits|=2;
    else if(c>=0x600 && c<=0x7bf) bits|=4;
    else if(c>=0x900 && c<=0xdff) bits|=8;
    else if(c>=0x400 && c<=0x52f) bits|=16;
    else if(c>=0x590 && c<=0x5ff) bits|=32;
    else if((c>=0xe00 && c<=0x109f)||(c>=0x1780 && c<=0x17ff)) bits|=64;
    else if((c>=0x1200 && c<=0x16ff)||(c>=0xa000 && c<=0xabff)) bits|=128;
    if(broken>=2 || (broken && non>=3)) return true;
    const U sc=__builtin_popcount(bits);
    if(sc>=3 || (sc>=2 && pua)) return true;
  }
  return pua>=3 && pua*3>=len;
}
} // namespace hex::preset

namespace hex::preset {
// Fields additionally split letter-digit boundaries, collapse whitespace,
// and strip the storage prefix. Raw text retains spacing, case and punctuation.
inline Text normalize(Text s,Memory& mem,bool& failed,bool field=false,bool scoped=false,U* map=nullptr) {
  if(!s.n) return s;
  if(field) {
    s=strip(s);
    for(C c: u"msg") if(c && fold(s[0])==c && s[1]=='_') s=s.slice(2);
  }
  U* origin=map?mem.take<U>(s.n*4):nullptr;
  if(map && !origin) { failed=true;return {}; }
  const Text nfc=unicode::normalize(s,mem,failed,origin);
  Buf out(mem,3*nfc.n+1,failed);
  U prev=0,idx=0;
  bool gap=false;
  for(U i=0;i<nfc.n;) {
    const U cp=unicode::scalar(nfc,i);
    const U step=cp>65535?2:1;
    const U cat=unicode::category(cp);
    using namespace unicode;
    const bool split=cat==Upper && (prev==Lower || prev==Number ||
      (prev==Upper && category(scalar(nfc,i+step))==Lower));
    const bool number_split=field && cat==Number && (prev==Lower || prev==Upper || prev==Letter);
    if(split || number_split) out.put(' ');
    if(map) {
      const U raw=nfc.p==s.p?i:origin[idx];
      if(raw<s.n) map[raw]=out.n;
      if(raw+1<s.n && step==2) map[raw+1]=out.n+1;
    }
    ++idx;
    if(field && (cp=='_' || cp=='-' || cp=='.' || (cp<=65535 && space(cp)) ||
       (scoped && cp==':' && (nfc[i-1]==':' || nfc[i+1]==':')))) gap=true;
    else {
      if(gap && out.n) out.put(' ');
      gap=false;
      U unit=field?lowercase(cp):cp=='_'?' ':cp;
      if(unit>65535) { unit-=65536; out.put(0xd800+(unit>>10));out.put(0xdc00+(unit&1023)); }
      else out.put(unit);
      if(field && cp==0x130) out.put(0x307);
    }
    i+=step;
    prev=cat;
  }
  return out.text();
}
inline Text normalized_callable(Callable info,Memory& mem,bool& failed) {
  auto owner=normalize(info.owner,mem,failed,true,true);
  auto leaf=normalize(info.leaf,mem,failed,true,true);
  if(!owner.n || !leaf.n) return owner.n?owner:leaf;
  Buf out(mem,owner.n+leaf.n+1,failed);
  out.append(owner);out.put(' ');out.append(leaf);
  return out.text();
}
} // namespace hex::preset
