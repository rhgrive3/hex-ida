#pragma once
#include "auto_rank_unicode_data.hpp"
namespace hex::preset::unicode {
enum Cat : U { Other, Upper, Lower, Number, Letter, Mark };
inline U scalar(Text s,U at) {
  const U a=s[at], b=s[at+1];
  if(a>=0xd800 && a<0xdc00 && b>=0xdc00 && b<0xe000) return 0x10000+((a-0xd800)<<10)+(b-0xdc00);
  return a;
}
inline void append(C* buf,U& pos,U c) {
  if(c>=0x10000) {
    c-=0x10000;
    buf[pos++]=0xd800+(c>>10);
    buf[pos++]=0xdc00+(c&1023);
  } else buf[pos++]=c;
}
inline const Range& attrs(U cp) {
  U lo=0,hi=sizeof(ranges)/sizeof(Range);
  while(lo+1<hi) {
    U mid=(lo+hi)/2;
    if((ranges[mid].packed&0x1fffffu)<=cp) lo=mid;
    else hi=mid;
  }
  return ranges[lo];
}
inline U category(U cp) {
  if(cp<128) return upper(cp)?Upper:lower(cp)?Lower:digit(cp)?Number:Other;
  return (attrs(cp).packed>>21)&7u;
}
inline U ccc(U cp) { return cp<0x300?0:attrs(cp).packed>>24; }
inline U lowercase(U cp) { return cp<128 ? fold(cp) : cp+attrs(cp).delta; }
inline U compose(U a,U b) {
  if(a>=0x1100 && a<0x1113 && b>=0x1161 && b<0x1176)
    return 0xac00+((a-0x1100)*21+b-0x1161)*28;
  if(a>=0xac00 && a<=0xd7a3 && (a-0xac00)%28==0 && b>0x11a7 && b<0x11c3) return a+b-0x11a7;
  U lo=0,hi=sizeof(pair_index)/sizeof(uint16_t);
  while(lo<hi) {
    U mid=(lo+hi)/2;
    const auto& d=decomp[pair_index[mid]];
    if(d.first==a && d.second==b) return d.cp;
    if(d.first<a || (d.first==a && d.second<b)) lo=mid+1;
    else hi=mid;
  }
  return 0;
}
inline void expand(U* seq,U& count,U cp) {
  // A precomposed Hangul syllable is already a starter. Only explicit
  // Jamo and the LV+T case need to be handled during recomposition.
  if(cp>=0xc0) {
    U lo=0,hi=sizeof(decomp)/sizeof(Decomposition);
    while(lo<hi) {
      U mid=(lo+hi)/2;
      const auto& d=decomp[mid];
      if(d.cp==cp) {
        expand(seq,count,d.first);
        if(d.second) expand(seq,count,d.second);
        return;
      }
      if(d.cp<cp) lo=mid+1; else hi=mid;
    }
  }
  seq[count++]=cp;
}
inline Text normalize(Text s, Memory& mem,bool& failed,U* origin) {
  bool unicode=false;
  for(U i=0;i<s.n;++i) if(s[i]>=128) { unicode=true;break; }
  if(!unicode) return s;
  // The longest canonical decomposition has four scalars. Reuse this
  // column for the recomposed sequence and bound pathological mark runs.
  U* seq=mem.take<U>(s.n*4);
  C* dest=mem.take<C>(s.n*4);
  if(!seq || !dest) { failed=true;return {}; }
  U count=0, moves=0;
  for(U i=0;i<s.n;) {
    U cp=scalar(s,i), prev=count;
    expand(seq,count,cp);
    for(U j=prev;j<count;++j) {
      if(origin) origin[j]=i;
      const U combining=ccc(seq[j]);
      for(U k=j;combining && k && ccc(seq[k-1])>combining;--k) {
        if(++moves>2000000) { failed=true;return {}; }
        const U tmp=seq[k-1];seq[k-1]=seq[k];seq[k]=tmp;
        if(origin) { const U pos=origin[k-1];origin[k-1]=origin[k];origin[k]=pos; }
      }
    }
    i+=cp>65535?2:1;
  }
  U used=0,starter=none,last=0;
  for(U i=0;i<count;++i) {
    U cp=seq[i], combining=ccc(cp);
    if(starter!=none && (!last || last<combining)) {
      const U merged=compose(seq[starter],cp);
      if(merged) { seq[starter]=merged;continue; }
    }
    if(!combining) starter=used;
    last=combining;
    if(origin) origin[used]=origin[i];
    seq[used++]=cp;
  }
  U n=0;
  for(U i=0;i<used;++i) append(dest,n,seq[i]);
  return {dest,n};
}
} // namespace hex::preset::unicode
