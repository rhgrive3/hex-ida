#pragma once
#include "analysis/auto_verify.hpp"
#include "analysis/auto_rank_pattern.hpp"
#include "arm64_insn_bits.hpp"

namespace hex::verify {
// Same UTF-16 grammar as the manual formula query. A source-line number,
// asset path or C++ signature is not evidence for a numeric instruction.
using preset::Text;
using preset::lit;
struct Formula {
  static constexpr Text filters[]={
    lit(uR"re((?:^|\b)_?Z(?:N\d+[A-Za-z_]|K\d+|St|T[A-Z]))re"),
    lit(uR"re(^\s*(?:\[[^\]]{1,40}\]\s*|<[A-Za-z0-9_.:-]{1,32}>\s*|(?:ERROR|WARN(?:ING)?|INFO|DEBUG|TRACE|FATAL|LOG|ASSERT(?:ION)?)\s*[:\[]))re"),
    lit(uR"re(\.(?:c|cc|cpp|cxx|h|hpp|m|mm|swift|java|kt|cs|rs|go):\d+)re"),
    lit(uR"re((?:^|[\s"'(\[])(?:[\w.%/-]+\/)?[\w.%-]+\.(?:png|jpe?g|webp|gif|svg|bmp|tga|dds|pvr|astc|ktx|mp3|wav|ogg|m4a|aac|mp4|mov|json|xml|plist|yaml|yml|ini|cfg|csv|tsv|txt|bin|dat|db|sqlite|sql|lua|js|ts|py|rb|sh|cpp|cxx|cc|c|h|hpp|hh|mm|m|swift|kt|java|cs|rs|go|dll|so|dylib|a|o|obj|exe|apk|ipa|zip|gz|tar|pak|bundle|asset|prefab|unity|fbx|ttf|otf|woff2?|fnt|shader|glsl|metal|hlsl|vert|frag|html?|css)(?:$|\b|[\s"')\]:]))re"),
    lit(uR"re((?:\b[A-Za-z_]\w*::[A-Za-z_~]\w*\s*\(|\b(?:const\s+)?(?:void|bool|int|float|double|char|size_t|u?int\d+_t|auto|std::\w+)\s+[A-Za-z_]\w*::|::[A-Za-z_]\w*<[^>]*>))re"),
    lit(uR"re((?:[+×÷*=<≥≤>]|(?:\d|\)|%[diuoxXfFeEgG])\s*[-\/]\s*(?:\d|\(|%[A-Za-z])|%[-+0 #]*(?:\d+|\*)?(?:\.(?:\d+|\*))?(?:hh|h|ll|l|z|t|j|L)?[diuoxXfFeEgG]|\d+\s*%|\b(?:min|max|clamp|floor|ceil|round|mod)\s*\())re"),
  };
  preset::Patterns vm[6]{};
  preset::Re regex[6]{};
  struct Entry { uint64_t value; uint32_t text, count; };
  Entry* entries;
  uint32_t capacity;
  bool any=false;
  bool init(preset::Memory& mem) {
    for (uint32_t i=0;i<6;++i) {
      const auto n=3*filters[i].n+16;
      auto* code=mem.take<preset::Inst>(n);
      if (!code) return false;
      vm[i]={filters[i],code,n,0,false};
      regex[i]=vm[i].compile(0,filters[i].n,i!=0);
      if (vm[i].failed) return false;
    }
    entries=mem.take<Entry>(capacity);
    if (!entries) return false;
    __builtin_memset(entries,0,sizeof(Entry)*capacity);
    return true;
  }
  Entry* lookup(uint64_t value) {
    if (value<10 || value>9007199254740991ull) return nullptr;
    uint32_t index=static_cast<uint32_t>(value*2654435761u)%capacity;
    for (uint32_t i=0;i<capacity;++i) {
      auto* e=entries+index;
      if (!e->value || e->value==value) return e;
      if (++index==capacity) index=0;
    }
    return nullptr;
  }
  // Fullwidth punctuation, letters and digits read as their ASCII forms.
  static char16_t at(Text t, uint32_t i) {
    const auto c=t[i];
    return c>=0xff01 && c<=0xff5e ? char16_t(c-0xfee0) : c;
  }
  static bool letter(char16_t c) { return c=='_' || (preset::word(c) && !preset::digit(c)); }
  static bool tag(char16_t c) { return c=='/' || (c!='_' && letter(c)); }
  static uint32_t before(Text t, uint32_t i) {
    while (i && preset::space(t[i-1])) --i;
    return i;
  }
  static uint32_t after(Text t, uint32_t i) {
    while (preset::space(t[i])) ++i;
    return i;
  }
  static bool conversion(Text t, uint32_t last) {
    const auto end=at(t,last);
    if (end!='d' && end!='i' && end!='u' && end!='o' && end!='x' && end!='X' &&
        end!='f' && end!='F' && end!='e' && end!='E' && end!='g' && end!='G') return false;
    for (uint32_t k=1;k<=9 && k<=last;++k) {
      const auto c=at(t,last-k);
      if (c=='%') return true;
      if (c!='-' && c!='+' && c!=' ' && c!='#' && !preset::digit(c) && c!='.' && c!='*' &&
          c!='h' && c!='l' && c!='L' && c!='z' && c!='j' && c!='t') return false;
    }
    return false;
  }
  static bool call(Text t, uint32_t open) {
    constexpr Text names[]={lit(u"min"),lit(u"max"),lit(u"clamp"),lit(u"floor"),lit(u"ceil"),lit(u"round"),lit(u"mod")};
    open=before(t,open);
    uint32_t start=open;
    while (start && preset::word(at(t,start-1))) --start;
    for (const auto& name : names) {
      if (open-start!=name.n) continue;
      uint32_t k=0;
      while (k<name.n && (at(t,start+k)|32)==name[k]) ++k;
      if (k==name.n) return true;
    }
    return false;
  }
  static bool infix(char16_t c) { return c==u'×' || c==u'÷' || c=='*'; }
  // `rate /` in "atk * rate / 100": a name counts only after another operator.
  static bool term(Text t, uint32_t sign, char16_t op) {
    uint32_t p=before(t,sign), start=p;
    const bool spaced=p!=sign;
    if (op=='-' && !spaced) return false;
    while (start && preset::word(at(t,start-1))) --start;
    // The name begins at its first letter or underscore: "2x" is not a name.
    if (start==p || preset::digit(at(t,start))) return false;
    p=before(t,start);
    if (!p) return false;
    const auto c=at(t,p-1);
    return infix(c) || c=='+' || (c=='=' && spaced && (op=='-' || p<start));
  }
  // REG-FORMULA-OPERAND (tests/formula-operand.test.mjs). A constant must be
  // an operand of the text's formula. "AI movement speed: 0 - 10" let the
  // newline character (10) confirm fheroes2's settings writer as the code
  // that handles speed. Two literals joined by - or / are a range or a date,
  // "AES-100" is a name, "<b>100</b>" is markup, and a bare % or = marks a
  // share or a setting. Same rule as the manual query, isFormulaOperand in
  // location-function.js, which gives the accepted forms.
  static bool operand(Text t, uint32_t start, uint32_t end) {
    constexpr uint32_t window=200;
    if (start>window) { t=t.slice(start-window); end-=start-window; start=window; }
    t.n=t.n-end>window ? end+window : t.n;
    const uint32_t l=before(t,start);
    end=after(t,end);
    const auto relation=[](char16_t c){ return c=='<' || c=='>' || c=='=' || c=='!'; };
    const char16_t a=l ? at(t,l-1) : u'\0', b=l>1 ? at(t,l-2) : u'\0', c=at(t,end), d=at(t,end+1);
    if (infix(a) || a==u'≥' || a==u'≤' || a=='<' || (a=='=' && relation(b)) || (a=='+' && b!='+') ||
        infix(c) || c==u'≥' || c==u'≤' || c=='>' || ((c=='=' || c=='!') && d=='=') || (c=='+' && d!='+') ||
        (c=='<' && !tag(d))) return true;
    if (a=='=' && (b=='-' || b=='/')) {
      const auto p=before(t,l-2);
      const char16_t x=p ? at(t,p-1) : u'\0';
      if (preset::word(x) || x==')' || x==']') return true;
    }
    if (a=='>') {
      uint32_t p=l-1;
      while (p && at(t,p-1)!='<' && at(t,p-1)!='>') --p;
      if (!p || at(t,p-1)!='<' || !tag(at(t,p))) return true;
    }
    if (a=='-' || a=='/') {
      const auto p=before(t,l-1);
      const char16_t x=p ? at(t,p-1) : u'\0';
      const bool mark=(x>=0x2000 && x<=0x206f) || (x>=0x3000 && x<=0x303f);
      if (x==')' || x==']' || x=='}' || (x>=128 && !mark) || (p && conversion(t,p-1)) || term(t,l-1,a)) return true;
    }
    if (c=='-' || c=='/') {
      uint32_t p=after(t,end+1);
      const auto x=at(t,p);
      if (x=='(' || x=='[' || x=='%') return true;
      if (letter(x)) {
        while (preset::word(at(t,p))) ++p;
        const auto y=at(t,after(t,p));
        if (infix(y) || y=='+') return true;
      }
    }
    uint32_t depth=0;
    for (uint32_t i=start;i--;) {
      const auto x=at(t,i);
      if (x==')') ++depth;
      else if (x=='(' && !depth--) {
        if (call(t,i)) return true;
        const auto p=before(t,i);
        if (p && (preset::word(at(t,p-1)) || at(t,p-1)>=128)) return false;
        depth=0;
      }
    }
    return false;
  }
  bool add(Text text, uint32_t id) {
    const auto t=preset::trim(text);
    if (!t.n) return true;
    for (uint32_t i=0;i<6;++i) {
      const bool found=vm[i].search(regex[i],t).start!=none;
      if (vm[i].failed) return false;
      if (found!=(i==5)) return true;
    }
    for (uint32_t p=0;p<t.n;) {
      if (!preset::digit(t[p])) { ++p; continue; }
      const auto left=t[p-1];
      const uint32_t start=p;
      uint64_t v=0;
      do {
        if (v<=9007199254740991ull) v=10*v+(t[p]-'0');
        ++p;
      } while (preset::digit(t[p]));
      if (preset::word(left) || left=='.' || preset::word(t[p]) ||
          (t[p]=='.' && preset::digit(t[p+1])) || v<10 || v>9007199254740991ull ||
          !operand(t,start,p)) continue;
      auto* e=lookup(v);
      if (!e) return false;
      if (!e->value) *e={v,id,0};
      any=true;
    }
    return true;
  }
};

enum CandidateFlag : uint32_t {
  WantsStores=1, WantsNumeric=2, WantsDensity=4, HasField=8, NamedField=16, HasNumeric=32
};
struct Candidate {
  uint32_t* out;
  double* weights;
  uint32_t flags;
  const Row* rows;
  const uint32_t* words;
  uint32_t n;
  static double strength(double value) { return value>1 ? 1 : value; }
  static bool clamp(const Row& r) {
    return (r.has(Threshold) && !r.has(UsesFlags)) || r.has(Conditional) ||
      (r.op>=Csel && r.op<=Csneg) || (r.op>=Fmax && r.op<=Fminnm);
  }
  void field(uint32_t load, uint32_t store, uint32_t op, bool clamped) {
    const uint32_t index=out[2]++;
    if (clamped) ++out[3];
    if (index<6) {
      const auto& r=rows[store];
      auto* f=out+20+6*index;
      f[0]=r.base; f[1]=static_cast<uint32_t>(r.disp); f[2]=op;
      f[3]=clamped; f[4]=load; f[5]=store;
    }
  }
  // REG-REFERENCE-COUNT (tests/goal-own-code.test.mjs). ldaxr x9,[x8];
  // sub x10,x9,#1; stlxr w11,x10,[x8] releases a shared pointer. Nearly every
  // C++ function does so, and it was reported as "changes a value with a limit"
  // for HP, attack and damage. Only an exclusive pair that moves by exactly
  // one is meant; an ordinary counter stays evidence.
  bool counts_references(uint32_t load, uint32_t store) const {
    const auto exclusive=[&](uint32_t i) { return (words[i]&0x3f000000u)==0x08000000u; };
    if (store>=n || load>=store || !exclusive(load) || !exclusive(store)) return false;
    for (uint32_t i=load+1;i<store;++i) if ((words[i]&0x1ffffc00u)==0x11000400u) return true;
    return false;
  }
  void rmw(arm64::RmwHit* hits) {
    for (uint32_t i=0;i<n;++i) {
      const auto& r=rows[i];
      if (!r.has(Store) || r.has(Stack|Indexed)) continue;
      if (!r.has(Stack) && r.has(Self) && !(flags&HasField)) ++out[0];
      bool sub=false,add=false,clamped=false;
      for (uint32_t j=i;j && i-j<16;) {
        const auto& t=rows[--j];
        if (t.has(Call|Ret|Unknown) || t.writes(r.base)) break;
        if (t.has(Load|Store) && same_slot(r,t)) {
          if (t.has(Load) && (sub || add) && !counts_references(j,i)) {
            for (uint32_t k=i+1;!clamped && k<n && k<i+4;++k) clamped=clamp(rows[k]);
            field(j,i,sub ? 1 : 2,clamped);
          }
          break;
        }
        sub|=t.op==Sub || t.op==Subs || t.op==Fsub;
        add|=t.op==Add || t.op==Adds || t.op==Fadd;
        clamped|=clamp(t);
      }
    }
    if (!out[3]) {
      const auto found=arm64::scan_arm64_rmw_core(reinterpret_cast<const uint8_t*>(words),4*n,hits,n,nullptr);
      uint32_t count=0;
      for (uint32_t j=0;j<found && j<n;++j)
        if (!counts_references(hits[j].load_off/4,hits[j].store_off/4)) hits[count++]=hits[j];
      bool has_clamped=false;
      for (uint32_t j=0;j<count;++j) if (hits[j].flags&1) has_clamped=true;
      if (count && (has_clamped || !out[2])) {
        out[2]=0;
        for (uint32_t j=0;j<count;++j) {
          const auto& h=hits[j];
          if (has_clamped && !(h.flags&1)) continue;
          field(h.load_off/4,h.store_off/4,h.op_kind,has_clamped);
        }
      }
    }
    if (out[0]) weights[0]=0.55;
    if (out[2]) weights[2]=out[3] ? strength(0.7+0.15*out[3]) : strength(0.55+0.15*out[2]);
  }
  void numeric(Formula& formula) {
    uint32_t page=0, matched=0;
    bool arithmetic=false;
    for (uint32_t i=0;i<n;++i) {
      const auto& r=rows[i];
      const auto op=r.op, w=words[i];
      if ((w&0x9f000000u)==0x90000000u) { page|=regbit(r.dst); continue; }
      const bool add=op==Add || op==Sub || op==Adds || op==Subs;
      const bool frame=add && (r.dst==29 || r.a==29 || ((w&0x1f000000u)==0x11000000u &&
          (((w>>5)&31)==31 || (w&31)==31)));
      const bool address=op==Add && (page&regbit(r.a));
      const bool fp_add=op==Fadd || op==Fsub;
      const bool mul=op==Mul || op==Madd || op==Msub || op==Sdiv || op==Udiv || op==Fmul || op==Fdiv;
      const bool arith=(add && !frame) || fp_add || mul || op==Smull || op==Umull ||
        op==Fmadd || op==Fmsub || op==Lsl || op==Lsr || op==Asr;
      if (mul || fp_add || (add && !frame && r.b!=29 && r.dst!=zr && !(address && r.has(Imm)))) ++out[1];
      arithmetic|=arith;
      if (r.has(Call|Branch|Ret)) page=0;
      else page&=~(regbit(r.dst)|regbit(r.dst2));
      if (!formula.any || !r.has(Imm) || frame || address) continue;
      const bool mov=op==Mov || op==Movk;
      if (!mov && !add && !r.has(Threshold) && !(op==And && r.has(SetsFlags) && r.dst==zr)) continue;
      if ((w&0x1f800000u)==0x12800000u && (((w>>29)&3)==0 || (w&(3u<<21)))) continue;
      if ((w&0x1f000000u)==0x11000000u && (w&(1u<<22))) continue;
      auto* entry=formula.lookup(r.imm);
      if (!entry || !entry->value) continue;
      if (!entry->count) ++out[8];
      if (arith) ++matched;
      if (++entry->count>out[6]) {
        out[4]=static_cast<uint32_t>(entry->value);
        out[5]=static_cast<uint32_t>(entry->value>>32);
        out[6]=entry->count;
        out[7]=entry->text;
      }
    }
    if (flags&(HasField|HasNumeric)) out[1]=0;
    weights[1]=strength(out[1]/3.0);
    if (out[6]) {
      out[9]=matched ? matched : uint32_t(arithmetic);
      weights[3]=strength(0.5+0.1*out[6]);
    }
  }
  static bool is_xor(const Row& r, uint32_t w) {
    if (r.op==Eor) return r.has(Imm) || r.a!=r.b || (w&(1u<<21));
    if ((w&0xbfe0fc00u)==0x2e201c00u) return ((w>>5)&31)!=((w>>16)&31);
    return (w&0xffe08000u)==0xce000000u;
  }
  // Count instruction classes for the existing structural summary.
  void density() {
    uint32_t bitwise=0;
    for (uint32_t i=0;i<n;++i) {
      const auto& r=rows[i];
      const auto w=words[i];
      if (is_xor(r,w)) { ++out[11]; ++bitwise; }
      else if (arm64::is_hw_crypto(w)) ++out[10];
      else if ((w&0x7f800000u)==0x13800000u || (w&0x7fe0fc00u)==0x1ac02c00u) {
        ++out[12]; ++bitwise;
      } else if (r.op==Bic || r.op==And || r.op==Orr || r.op==Lsl || r.op==Lsr || r.op==Asr) ++bitwise;
      if (r.has(Loop) && !out[13]) {
        const auto j=static_cast<uint32_t>(r.target/4);
        if (j>=i || i-j>64) continue;
        bool load=false,store=false,has_xor=false;
        for (uint32_t k=j;k<i;++k) {
          load|=rows[k].has(Load); store|=rows[k].has(Store); has_xor|=is_xor(rows[k],words[k]);
        }
        out[13]=load && store && has_xor;
      }
    }
    const auto ratio=double(bitwise)/double(n);
    out[14]=bitwise;
    if (out[10]) weights[4]=strength(0.75+0.1*out[10]);
    else if (out[13] || (bitwise>=6 && ratio>=0.22 && (out[12] || out[11]>=3))) {
      weights[4]=strength(0.55+(out[13] && ratio<0.25 ? 0.25 : ratio));
      weights[5]=static_cast<uint32_t>(ratio*100.0+0.5)/100.0;
    }
  }
};
} // namespace hex::verify
