#pragma once
#include "hex_abi.hpp"

// The dictionaries supplied by goals.js and vendors.js are expressions over
// UTF-16 code units. Compile only their bounded grammar. Ordered alternatives,
// greedy/lazy repeats and the first unblocked span all affect the reported
// term. Unsupported syntax is an error, never a successful negative match.
namespace hex::preset {
using U = uint32_t;
using C = char16_t;
constexpr U none = UINT32_MAX;
struct Text {
  const C* p;
  U n;
  C operator[](U i) const { return i < n ? p[i] : 0; }
  Text slice(U start, U end = none) const {
    if (end > n) end = n;
    if (start >= end) return {p, 0};
    return {p + start, end - start};
  }
};
template<U N> constexpr Text lit(const C (&s)[N]) { return {s,N-1}; }
inline bool eq(Text a, Text b) {
  if (a.n != b.n) return false;
  for (U i=0;i<a.n;++i) if (a[i]!=b[i]) return false;
  return true;
}
inline bool at(Text s, U pos, Text a) {
  return pos <= s.n && a.n <= s.n-pos && eq(s.slice(pos,pos+a.n),a);
}
inline U find(Text s, Text a, U pos=0) {
  for (;pos<s.n;++pos) if (at(s,pos,a)) return pos;
  return none;
}
inline bool upper(C c) { return c>='A' && c<='Z'; }
inline bool lower(C c) { return c>='a' && c<='z'; }
inline bool digit(C c) { return c>='0' && c<='9'; }
inline bool word(C c) { return lower(c) || upper(c) || digit(c) || c=='_'; }
inline C fold(C c) { return upper(c) ? c+32 : c; }
inline bool space(C c) {
  return c==' ' || (c>=9 && c<=13) || c==160 || c==0x1680 || (c>=0x2000 && c<=0x200a)
    || c==0x2028 || c==0x2029 || c==0x202f || c==0x205f || c==0x3000 || c==0xfeff;
}
inline Text trim(Text a) {
  U i=0;
  while(i<a.n && space(a[i])) ++i;
  while(a.n>i && space(a[a.n-1])) --a.n;
  return a.slice(i);
}
inline bool in(C c, Text chars) {
  for(U i=0;i<chars.n;++i) if (chars[i]==c) return true;
  return false;
}
inline U number(Text s, U& i) {
  U n=0;
  while(digit(s[i])) {
    if(n<10000000) n=n*10+(s[i]-'0');
    ++i;
  }
  return n;
}

struct Memory {
  uint8_t* p;
  U left;
  template<class T> T* take(U n) {
    const U pad = static_cast<U>(-reinterpret_cast<uintptr_t>(p)) & (alignof(T)-1);
    if (pad>left || n>(left-pad)/sizeof(T)) return nullptr;
    T* out = reinterpret_cast<T*>(p+pad);
    p+=pad+n*sizeof(T);
    left-=pad+n*sizeof(T);
    return out;
  }
};

enum Op : uint8_t { End, Literal, Class, Any, Space, Digit, Word, Boundary, Start, Finish,
                    Split, Jump, Ahead, Negative, Behind, NotBehind };
struct Inst {
  U a,b;
  uint16_t min,max;
  Op op;
  bool lazy, insensitive;
};
struct Re {
  U start,leads;
  C initial;
  bool anchored;
};
struct Span { U start,end; };
struct Patterns {
  Text dict;
  Inst* ins;
  U capacity,used;
  bool failed;

  U emit(Op op, U a=0, U b=0) {
    if(used>=capacity) { failed=true; return 0; }
    ins[used]={a,b,1,1,op,false,false};
    return used++;
  }
  C escape(C c) {
    switch(c) {
      case 't': return 9;
      case 'n': return 10;
      case 'r': return 13;
      default:
        if(lower(c)||upper(c)||digit(c)) failed=true;
        return c;
    }
  }
  // Emit concatenation, then patch the preceding split when an ordered
  // alternative appears. A literal or class repeat uses one instruction
  // irrespective of subject length.
  void expression(U& i,U end,bool ci,U depth) {
    if(depth>16) { failed=true; return; }
    U j=emit(Jump,used+1);
    U chain=0;
    while(i<end && dict[i]!=')' && !failed) {
      const C c=dict[i++];
      if(c=='|') {
        chain=emit(Jump,chain);
        ins[j].op=Split;
        ins[j].b=used;
        j=emit(Jump,used+1);
        continue;
      }
      const U k=used;
      bool group=false;
      switch(c) {
        case '(': {
          Op op=Jump;
          if(dict[i]=='?') {
            ++i;
            switch(dict[i++]) {
              case ':': break;
              case '!': op=Negative; break;
              case '=': op=Ahead; break;
              case '<':
                if(dict[i]=='!') op=NotBehind;
                else if(dict[i]=='=') op=Behind;
                else failed=true;
                ++i;
                break;
              default: failed=true;
            }
          }
          emit(op,used+1);
          expression(i,end,ci,depth+1);
          if(i>=end || dict[i++]!=')') { failed=true; return; }
          if(op!=Jump) { emit(End); ins[k].b=used; }
          group=true;
          break;
        }
        case '[': {
          const U a=i;
          if(dict[i]=='^') ++i;
          while(i<end && dict[i]!=']') {
            if(dict[i++]=='\\') {
              if(!in(dict[i],lit(u"wsd"))) escape(dict[i]);
              ++i;
            }
          }
          if(i>=end) { failed=true; return; }
          emit(Class,a,i);
          ++i;
          break;
        }
        case '\\': {
          if(i>=end) { failed=true;return; }
          const C d=dict[i++];
          if(d=='s') emit(Space);
          else if(d=='d') emit(Digit);
          else if(d=='w') emit(Word);
          else if(d=='b') emit(Boundary);
          else emit(Literal,escape(d));
          break;
        }
        case '.': emit(Any); break;
        case '^': emit(Start); break;
        case '$': emit(Finish); break;
        case '*': case '+': case '?': case '{': failed=true; return;
        default: emit(Literal,c);
      }
      if(failed) return;
      Inst& x=ins[k];
      x.insensitive=ci;
      if(ci && x.op==Literal) x.a=fold(x.a);
      if(i>=end || !in(dict[i],lit(u"*?+{"))) continue;
      const C q=dict[i++];
      if(group) {
        if(x.op!=Jump || q=='{') { failed=true;return; }
        if(q!='?') emit(Split,k+1,used+1);
        if(q!='+') { x.op=Split;x.b=used; }
        continue;
      }
      if(x.op>=Boundary) { failed=true;return; }
      x.min=q=='+'?1:0;
      x.max=q=='?'?1:65535;
      if(q=='{') {
        U lo=number(dict,i),hi=lo;
        if(dict[i]==',') { ++i; hi=digit(dict[i])?number(dict,i):65535; }
        if(i>=end || dict[i++]!='}' || lo>hi || hi>65535) { failed=true;return; }
        x.min=lo; x.max=hi;
      }
      if(i<end && dict[i]=='?') { x.lazy=true;++i; }
    }
    while(chain) {
      const U next=ins[chain].a;
      ins[chain].a=used;
      chain=next;
    }
  }
  U first(U pc,U depth=0) const {
    if(depth>32) return none;
    for(;;) {
      const auto& x=ins[pc++];
      if(x.op==Jump) { pc=x.a;continue; }
      if(x.op==Split) return first(x.a,depth+1)|first(x.b,depth+1);
      if(x.op==Start || x.op==Boundary) continue;
      if(x.op!=Literal) return none;
      return (1u<<(x.a&31u))|(!x.min?first(pc,depth+1):0u);
    }
  }
  Re compile(U i,U end,bool ci) {
    const U start=used;
    expression(i,end,ci,0);
    if(i!=end) failed=true;
    emit(End);
    if(failed) return {};
    U p=start;
    while(ins[p].op==Jump) p=ins[p].a;
    bool anchored=ins[p].op==Start;
    if(anchored) ++p;
    if(ins[p].op==Boundary) ++p;
    C initial=ins[p].op==Literal && ins[p].min ? static_cast<C>(ins[p].a) : 0;
    return {start,first(start),initial,anchored};
  }
  bool accept(const Inst& x, C c) {
    switch(x.op) {
      case Literal: return x.a==(x.insensitive?fold(c):c);
      case Digit: return digit(c);
      case Word: return word(c);
      case Space: return space(c);
      case Any: return c!='\n' && c!='\r' && c!=0x2028 && c!=0x2029;
      case Class: break;
      default: failed=true;return false;
    }
    U i=x.a;
    const bool neg=dict[i]=='^';
    if(neg) ++i;
    while(i<x.b) {
      C a=dict[i++];
      if(a=='\\') {
        const C d=dict[i++];
        if(d=='s' || d=='w' || d=='d') {
          if(d=='s'?space(c):d=='w'?word(c):digit(c)) return !neg;
          continue;
        }
        a=escape(d);
      }
      C b=a;
      if(i+1<x.b && dict[i]=='-') { ++i;b=dict[i++]; }
      if((c>=a && c<=b) || (x.insensitive && fold(c)>=fold(a) && fold(c)<=fold(b))) return !neg;
    }
    return neg;
  }
  U run(Text s,U pc,U pos,U& budget,U depth=0) {
    if(depth>=128) { failed=true;return none; }
    while(!failed) {
      if(!budget) { failed=true;return none; }
      --budget;
      const Inst& x=ins[pc++];
      switch(x.op) {
        case End: return pos;
        case Start: if(pos) return none; break;
        case Finish: if(pos!=s.n) return none;break;
        case Boundary: if(word(s[pos])==word(s[pos-1])) return none;break;
        case Jump: pc=x.a;break;
        case Split: {
          // REG-RANK-FIRST (tests/wasm-auto-rank.test.mjs): for a list
          // like armor|armour, skip only branches with a mismatched
          // mandatory first unit. Retain order and charge every split.
          const C initial=fold(s[pos]);
          const Inst* branch=&x;
          for(;;) {
            const Inst& lead=ins[branch->a];
            if(lead.op!=Literal || !lead.min || fold(lead.a)==initial) {
              const U r=run(s,branch->a,pos,budget,depth+1);
              if(r!=none) return r;
            }
            pc=branch->b;
            if(failed || ins[pc].op!=Split || !budget) break;
            --budget;
            branch=&ins[pc];
          }
          break;
        }
        case Ahead: case Negative: case Behind: case NotBehind: {
          bool yes=false;
          if(x.op==Behind || x.op==NotBehind) {
            // Dictionary lookbehinds are fixed-width and at most five units.
            for(U i=1;i<=pos && i<=8;++i) if(run(s,x.a,pos-i,budget,depth+1)==pos) { yes=true;break; }
          } else yes=run(s,x.a,pos,budget,depth+1)!=none;
          if(yes!=(x.op==Ahead || x.op==Behind)) return none;
          pc=x.b;
          break;
        }
        case Literal:
          if(x.min==1 && x.max==1) {
            if(pos==s.n || x.a!=(x.insensitive?fold(s[pos]):s[pos])) return none;
            ++pos;
            break;
          }
          [[fallthrough]];
        default: {
          const U start=pos;
          while(pos<s.n && pos-start<x.max && accept(x,s[pos])) ++pos;
          if(pos-start<x.min) return none;
          if(x.min==x.max) break;
          const U lo=start+x.min;
          if(x.lazy) {
            for(U p=lo;p<pos;++p) {
              U r=run(s,pc,p,budget,depth+1);
              if(r!=none) return r;
            }
          } else {
            while(pos>lo) {
              U r=run(s,pc,pos,budget,depth+1);
              if(r!=none) return r;
              --pos;
            }
          }
        }
      }
    }
    return none;
  }
  Span search(Re re,Text s,U from=0,U* missSteps=nullptr) {
    constexpr U limit=2000000;
    U budget=limit;
    if(re.initial && !re.anchored) {
      const auto first=fold(re.initial);
      for(U i=from;i<s.n && !failed;++i) {
        if(fold(s.p[i])!=first) continue;
        const U end=run(s,re.start,i,budget);
        if(end!=none) return {i,end};
      }
      return {none,none};
    }
    for(U i=from;i<=s.n && !failed;++i) {
      if(re.anchored && i) break;
      if(re.leads!=none && (i==s.n || !(re.leads&(1u<<(s[i]&31u))))) continue;
      if(re.initial && fold(s[i])!=fold(re.initial)) continue;
      const U end=run(s,re.start,i,budget);
      if(end!=none) return {i,end};
    }
    // REG-RAW-PREFIX. A miss can be cheap when the leading character
    // bitmap rules out most positions. Report only actual VM work.
    if(missSteps) *missSteps=limit-budget;
    return {none,none};
  }
};
} // namespace hex::preset
