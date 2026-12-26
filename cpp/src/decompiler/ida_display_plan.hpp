// Compute display decisions directly from the emitted text. No second
// masked string, regular-expression engine or host callbacks are needed.
#pragma once
#if defined(HEX_UNIFIED_WASM)
#include "c_emitter.hpp"
extern "C" const HexLineMapEntry* hex_engine_decompile_get_linemap_ptr();
extern "C" uint32_t hex_engine_decompile_get_linemap_count();
extern "C" const char* hex_engine_decompile_get_text_ptr();
extern "C" uint32_t hex_engine_decompile_get_text_len();
#endif
namespace ida_cleanup::display {
enum Kind : U { Blank, Decl, Sig, Ctrl, Comment, Stmt };
enum Flag : U { Prelude=8, Brace=16, Synthetic=32, Variable=64, Mapped=128, Folded=256 };
struct Scan : Cursor {
  explicit Scan(Str t):Cursor{t} {}
  U spaces() {
    U count=0;
    while (i<t.n) {
      if (is_ws(at())) ++i;
      else if (uint8_t(at())==0xc2 && i+2<=t.n && has_non_ascii_ws(t.p+i,2)) i+=2;
      else if (uint8_t(at())>=0xe0 && i+3<=t.n && has_non_ascii_ws(t.p+i,3)) i+=3;
      else break;
      ++count;
    }
    return count;
  }
  bool digits() {
    const U start=i;
    while (is_digit(at())) ++i;
    return i!=start;
  }
  bool type(bool legacy) {
    auto name=id();
    if (any(name,"float double")) return true;
    if (!legacy) {
      if (any(name,"vector128 id int long char")) return true;
      if (eq(name,"void")) { spaces(); return take('*'); }
      if (eq(name,"unsigned")) return spaces() && take("int");
    }
    Cursor c{name};
    c.take('u');
    if (!c.take("int") || !(c.take("8") || c.take("16") || c.take("32") || c.take("64") || c.take("128"))) return false;
    c.take("_t");
    return c.i==name.n;
  }
  bool declaration() {
    if (!t.n || t.p[t.n-1]!=';') return false;
    if (take("const") && !spaces()) return false;
    if (!type(false) || !spaces()) return false;
    do {
      spaces(); take('*');
      if (!id().n) return false;
      spaces();
      if (take('[')) {
        while (i<t.n && at()!=']') ++i;
        if (!take(']')) return false;
        spaces();
      }
    } while (take(','));
    if (take('=')) {
      const U start=i;
      while (i<t.n && at()!=';') ++i;
      if (start==i) return false;
    }
    return take(';') && i==t.n;
  }
  bool assignment(bool argument) {
    if (argument && !(take("uint64") && spaces())) return false;
    if (!take('x') || !digits()) return false;
    spaces();
    if (!take('=')) return false;
    spaces();
    if (!take('a')) return false;
    if (argument) {
      if (at()<'1' || at()>'8') return false;
      ++i;
    } else if (!digits()) return false;
    return take(';') && i==t.n;
  }
  bool folded() {
    if (!take("*(")) return false;
    while (i<t.n && at()!=')') ++i;
    if (i==2 || !take(")(")) return false;
    while (i<t.n) {
      if (at()=='\r' || (uint8_t(at())==0xe2 && t.n-i>=3 && uint8_t(t.p[i+1])==0x80 &&
                         (uint8_t(t.p[i+2])==0xa8 || uint8_t(t.p[i+2])==0xa9))) return false;
      if (!take(')')) { ++i; continue; }
      spaces();
      if (take("-=") || take("+=")) return true;
    }
    return false;
  }
};
inline bool starts(Str t,const char* prefix) { return Cursor{t}.take(prefix); }
inline bool control(Str t) {
  return eq(t,"{") || eq(t,"}") || eq(t,"break;") || eq(t,"continue;") ||
    starts(t,"if ") || starts(t,"if(") || starts(t,"while ") || starts(t,"while(") ||
    starts(t,"for ") || starts(t,"for(") || starts(t,"switch ") || starts(t,"switch(") ||
    starts(t,"} else") || starts(t,"else") || starts(t,"goto ") || starts(t,"do ");
}
struct Depth {
  char quote=0;
  bool block=false;
  U open,close;
  void read(Str line) {
    open=close=0;
    for (U i=0;i<line.n;++i) {
      const char c=line.p[i],next=i+1<line.n?line.p[i+1]:0;
      if (block) {
        if (c=='*' && next=='/') { block=false; ++i; }
      } else if (quote) {
        if (c=='\\') ++i;
        else if (c==quote) quote=0;
      } else if (c=='/' && next=='/') break;
      else if (c=='/' && next=='*') { block=true; ++i; }
      else if (c=='\'' || c=='"') quote=c;
      else if (c=='}') ++close;
      else if (c=='{') ++open;
    }
  }
  U advance(U depth) const { return depth+open>close?depth+open-close:0; }
};
inline bool legacyType(Str t) {
  Scan c(t);
  return c.type(true) && c.spaces() && (c.take('x') || c.take('w')) && c.digits() && c.take(';');
}
inline bool generalQ(Str t) {
  Scan c(t);
  if (!c.take("uint128") || !c.spaces() || !c.take('q') || !c.digits()) return false;
  c.spaces();
  if (!c.take('=')) return false;
  c.spaces();
  return c.take("0;");
}
inline U declarationFlags(Str t) {
  bool hidden=false;
  for (U i=0;i<t.n;++i) {
    if (i && is_word(t.p[i-1])) continue;
    Cursor c{t,i};
    if (c.take("var_")) return Variable;
    if (c.take("local_") || c.take("call_") || (c.take("self") && !is_word(c.at())) ||
        (t.p[i]=='a' && i+1<t.n && t.p[i+1]>='1' && t.p[i+1]<='8' && (i+2==t.n || !is_word(t.p[i+2]))))
      hidden=true;
  }
  return !hidden || Scan(t).assignment(true) ? Mapped : 0;
}
inline bool indirectCall(Str t) {
  for (U i=0;i<t.n;++i) {
    if (t.p[i]!='/') continue;
    Scan c(t); c.i=i;
    if (!c.take("/*")) continue;
    c.spaces();
    auto ci=[&](const char* word) {
      U j=c.i;
      for (;*word;++word)
        if (j>=t.n || (t.p[j++]|32)!=*word) return false;
      c.i=j;
      return true;
    };
    if ((ci("blr") && !is_word(c.at())) ||
        (ci("unresolved") && c.spaces() && ci("indirect")) ||
        (ci("indirect") && c.spaces() && ci("call"))) return true;
  }
  return false;
}
// REG-IDA-DISPLAY (tests/wasm-pseudoc-batch.test.mjs). A brace in a
// multi-line comment cannot change the owner of a later declaration.
// REG-IDA-DISPLAY-SOURCES. The IR printer records monotonically numbered
// source lines, but a folded operand may revisit a non-adjacent address.
// Stable deduplication must not change the public raw map or its block IDs.
template<class Entry>
inline bool sources(U* p,U bytes,U n,const Entry* map,U count) {
  if ((count && !map) || count>32768 || 16ull+12ull*n+16ull*count>bytes) return false;
  U* ends=p+3+2*n;
  U* out=ends+n;
  if (!(n&1)) *out++=0; // Align the packed u64 column and initialize padding.
  U* order=out+2*count;
  U* tmp=order+count;
  U used=0,i=0;
  for (U line=1;line<=n;++line) {
    const U base=i;
    while (i<count && map[i].line_no==line) ++i;
    const U size=i-base;
    if (size>1) {
      // Stable merge by address on each line. Mark repeats, then gather
      // in emission order. No quadratic scan on a very long expression.
      for (U j=0;j<size;++j) order[j]=j;
      for (U width=1;width<size;width*=2) {
        for (U left=0;left<size;left+=2*width) {
          const U mid=left+width<size?left+width:size;
          const U stop=mid+width<size?mid+width:size;
          U a=left,b=mid;
          for (U k=left;k<stop;++k) {
            const bool first=b==stop || (a<mid && map[base+order[a]].addr<=map[base+order[b]].addr);
            tmp[k]=first?order[a++]:order[b++];
          }
        }
        U* swap=order; order=tmp; tmp=swap;
      }
      for (U j=0;j<size;++j)
        tmp[order[j]]=j && map[base+order[j]].addr==map[base+order[j-1]].addr;
    }
    for (U j=0;j<size;++j) {
      if (size>1 && tmp[j]) continue;
      const V addr=map[base+j].addr;
      out[2*used]=U(addr);
      out[2*used+1]=U(addr>>32);
      ++used;
    }
    ends[line-1]=used;
  }
  return i==count;
}

// The first complete Allman signature is the only input to this guard.
// Preserve the original ASCII word boundaries, including in UTF-8 names.
inline bool signature(Str line,bool& leaks) {
  U stop=line.n;
  while (stop && (line.p[stop-1]==' ' || line.p[stop-1]=='\t')) --stop;
  if (!stop || line.p[stop-1]!=')' || str_find_c(line,"(")<0) return false;
  Scan s(line);
  while (s.i<line.n) {
    if (!is_word(s.at())) { ++s.i; continue; }
    const U start=s.i;
    while (is_word(s.at())) ++s.i;
    if (any(sub(line,start,s.i),"in_x19 in_x20 in_x21 in_x22 in_x23 in_x24 in_x25 in_x26 in_x27 in_x28 in_x29 in_x30 in_v8 in_v9 in_v10 in_v11 in_v12 in_v13 in_v14 in_v15")) {
      leaks=true;
      break;
    }
  }
  return true;
}

inline int32_t plan(U* p,U bytes,U n,U length) {
  if (12ull+8ull*n>bytes) return -1;
  const U prefix=12+8*n;
  Str source{};
  if (length==UINT32_MAX) {
#if defined(HEX_UNIFIED_WASM)
    source={hex_engine_decompile_get_text_ptr(),hex_engine_decompile_get_text_len()};
    if (!source.p || !source.n || source.n>8388608) return -1;
#else
    return -1;
#endif
  } else {
    if (length>bytes-prefix) return -1;
    source={reinterpret_cast<const char*>(p)+prefix,length};
  }
  const U outer=p[0], raw=p[1], options=p[2];
  if (options>7) return -1;
  if (options&4) {
#if defined(HEX_UNIFIED_WASM)
    if (length!=UINT32_MAX || !sources(p,bytes,n,hex_engine_decompile_get_linemap_ptr(),
                                      hex_engine_decompile_get_linemap_count())) return -1;
#else
    return -1;
#endif
  }
  bool seenSig=false,leaks=false;
  U loss=raw&(1|4|8|32|64);
  if (str_find_c(source,"/* unresolved indirect branch")>=0) loss|=1;
  if (((raw&2) && !(options&1)) || (options&2) || str_find_c(source,"/* arguments unknown */")>=0) loss|=2;
  if ((raw&16) && indirectCall(source)) loss|=16;

  bool legacy=false,general=false;
  U pos=0;
  for (U i=0;i<n;++i) {
    if (pos>source.n) return -1;
    const U start=pos;
    while (pos<source.n && source.p[pos]!='\n') ++pos;
    Scan c(sub(source,start,pos));
    if ((options&4) && !seenSig && pos+1<source.n && source.p[pos+1]=='{')
      seenSig=signature(c.t,leaks);
    const U spaces=c.spaces();
    Str t=sub(c.t,c.i,c.t.n);
    p[3+2*i]=start+c.i;
    p[4+2*i]=spaces;
    general|=generalQ(t);
    legacy|=legacyType(t) || str_find_c(t,"// … ほかに ")>=0 || str_find_c(t,"*(uint128 *)")>=0 ||
      str_find_c(t,"__builtin_trap();   // ここに来たら異常")>=0;
    ++pos;
  }
  if (pos!=source.n+1) return -1;
  legacy&=!general;
  p[0]=legacy;
  p[1]=loss;
  if (leaks) p[2]|=8;
  // REG-IDA-DISPLAY-COMPAT. An empty-line probe distinguishes a
  // rejected resident packet from an engine predating packed sources.
  if (!length && bytes==20 && n==1 && !options) p[2]=16;
  Depth depth;
  U level=0;
  bool seen=false,helper=false,pending=false;
  pos=0;
  for (U i=0;i<n;++i) {
    const U start=pos;
    while (pos<source.n && source.p[pos]!='\n') ++pos;
    Str t=sub(source,p[3+2*i],pos);
    depth.read(sub(source,start,pos));
    ++pos;
    const bool comment=starts(t,"/*") || starts(t,"//");
    const bool semi=t.n && t.p[t.n-1]==';';
    const bool pre=!seen && (helper || pending || level || starts(t,"/*") || starts(t,"typedef ") ||
      starts(t,"#") || starts(t,"static ") || starts(t,"extern ") || starts(t,"_Alignas(") ||
      semi || i<outer);
    auto statement=[&]() -> Kind {
      if (!t.n) return Blank;
      if (control(t) || (!pre && legacy && (eq(t,"return;") || starts(t,"return ") || starts(t,"__builtin_trap()")))) return Ctrl;
      if (comment) return Comment;
      if (level==1 && !depth.open && !depth.close && Scan(t).declaration()) return Decl;
      return Stmt;
    };
    Kind kind;
    if (pre) {
      Scan c(t);
      if (!helper && c.take("static") && c.spaces() && c.take("inline") && !is_word(c.at())) {
        kind=Decl;
        if (depth.open) { helper=true; pending=false; }
        else if (!semi) pending=true;
      } else if (pending) {
        if (depth.open) { kind=Ctrl; helper=true; pending=false; }
        else { kind=t.n?Decl:Blank; if (semi) pending=false; }
      } else kind=helper?statement():Decl;
      level=depth.advance(level);
      if (!level) helper=false;
    } else if (!seen) {
      kind=Sig;
      seen=true;
      level=depth.advance(0);
    } else {
      kind=statement();
      level=depth.advance(level);
    }
    U flags=kind;
    if (pre) flags|=Prelude;
    if (kind==Ctrl && (eq(t,"{") || eq(t,"}") || eq(t,"} else {") || eq(t,"else {"))) flags|=Brace;
    if (legacy && kind==Stmt && Scan(t).assignment(false)) flags|=Synthetic;
    const U decl=kind==Decl?declarationFlags(t):Mapped;
    flags|=decl&Variable;
    if (!pre && !legacy && (decl&Mapped)) {
      flags|=Mapped;
      if (kind==Stmt && Scan(t).folded()) flags|=Folded;
    }
    // Address origins: none, function entry, or the distinct line-map entries.
    const bool excluded=pre || kind==Decl || kind==Comment || kind==Blank || (flags&(Brace|Synthetic));
    if (!excluded) flags|=(kind==Sig?1u:2u)<<11;
    if (pre || (legacy ? (kind==Decl && !(flags&Variable)) : kind==Sig)) flags|=1u<<9;
    else if (!legacy && kind!=Comment && kind!=Blank && !(flags&Brace)) flags|=2u<<9;
    p[3+2*i]=flags;
  }
  return int32_t(n);
}
} // namespace ida_cleanup::display
