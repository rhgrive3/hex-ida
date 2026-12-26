#pragma once

// Included by auto_verify.cpp to share its bounded arena validation and
// ARM64 decoding helpers. All indices returned here refer to the caller's
// immutable input snapshot, never to memory owned by a verifier invocation.
namespace hex::verify::accessor_batch {

static HexStatus table(uint32_t* p, uint32_t size, uint32_t n, uint32_t keys) {
  if (keys>n || 1ull+2ull*n+keys!=size) return HEX_ERR_INVALID_ARG;
  uint32_t* const last=p+1+2*n;
  __builtin_memset(last,0,keys*sizeof(uint32_t));
  uint32_t used=0;
  for (uint32_t i=0; i<n; ++i) {
    const uint32_t key=p[1+2*i];
    if (key>=keys) return HEX_ERR_INVALID_ARG;
    if (!p[2+2*i]) continue;
    if (!last[key]) p[1+used++]=key;
    last[key]=i+1;
  }
  p[0]=used;
  // Explicit overrides update the value without changing insertion order.
  for (uint32_t i=0; i<used; ++i) p[1+i]=last[p[1+i]]-1;
  return HEX_OK;
}

// REG-AUTO-IVAR-PACK (tests/wasm-auto-verify.test.mjs). The FieldIndex
// and ObjC metadata can repeat the same VA before an explicit zero offset.
// Preserve first insertion order but take the last value, including zero.
// Stable byte passes avoid adversarial hash chains and compare all 64 bits.
static HexStatus ivars(uint32_t* p, uint32_t size, uint32_t n) {
  if(1ull+6ull*n!=size) return HEX_ERR_INVALID_ARG;
  auto* order=p+4*n;
  auto* scratch=order+n;
  uint64_t varying=0;
  for(uint32_t i=0;i<n;++i) {
    order[i]=i;
    varying|=wide(p)^wide(p+4*i);
  }
  for(uint32_t byte=0;byte<8;++byte) {
    // REG-AUTO-IVAR-PACK (tests/wasm-auto-verify.test.mjs). An
    // identical byte preserves order, even for non-adjacent duplicates.
    // Skip the whole stable pass, including the scratch-column swap.
    if(((varying>>(8*byte))&255u)==0) continue;
    uint32_t counts[256]{};
    const auto digit=[&](uint32_t i) { return (p[4*i+byte/4]>>(8*(byte%4)))&255u; };
    for(uint32_t i=0;i<n;++i) ++counts[digit(order[i])];
    uint32_t prefix=0;
    for(auto& count:counts) {
      const auto old=count;
      count=prefix;
      prefix+=old;
    }
    for(uint32_t i=0;i<n;++i) scratch[counts[digit(order[i])]++]=order[i];
    auto* tmp=order; order=scratch; scratch=tmp;
  }
  __builtin_memset(scratch,0,n*sizeof(uint32_t));
  for(uint32_t i=0,end;i<n;i=end) {
    const auto first=order[i];
    end=i+1;
    while(end<n && wide(p+4*first)==wide(p+4*order[end])) ++end;
    scratch[first]=order[end-1]+1;
  }
  uint32_t kept=0;
  for(uint32_t i=0;i<n;++i) if(scratch[i]) {
    const uint32_t last=scratch[i]-1;
    // kept <= i <= last, so writes cannot destroy a later source.
    p[4*kept]=p[4*i];
    p[4*kept+1]=p[4*i+1];
    p[4*kept+2]=p[4*last+2];
    p[4*kept+3]=p[4*last+3];
    ++kept;
  }
  p[6*n]=kept;
  return HEX_OK;
}

// REG-AUTO-IVAR-SNAPSHOT (tests/wasm-auto-verify.test.mjs). Offsets are
// supplied either as integer bits or JS Numbers. Do not let an unsafe,
// fractional or missing override erase a previous observation. The first
// radix scratch column transports the tags, then becomes free for sorting.
static HexStatus snapshot(uint32_t* p,uint32_t size,uint32_t n,bool indices) {
  if(1ull+6ull*n!=size) return HEX_ERR_INVALID_ARG;
  uint32_t valid_count=0;
  for(uint32_t i=0;i<n;++i) {
    const uint32_t raw=p[4*n+i],tag=raw&7;
    if(tag>3 || (raw>3 && raw!=9 && raw!=10 && raw!=11)) return HEX_ERR_INVALID_ARG;
    if(!tag) continue;
    // REG-AUTO-IVAR-COLUMNS (tests/wasm-auto-verify.test.mjs). 4.5
    // must not truncate onto VA 4 and overwrite a valid observation.
    uint64_t address=wide(p+4*i);
    if(raw&8) {
      const double value=__builtin_bit_cast(double,address);
      if(!(value>=0 && value<=9007199254740991.) || __builtin_floor(value)!=value) continue;
      address=static_cast<uint64_t>(value);
    }
    uint64_t offset=wide(p+4*i+2);
    if(tag==2) {
      const double value=__builtin_bit_cast(double,offset);
      if(!(value>=-9007199254740991. && value<=9007199254740991.) ||
         __builtin_floor(value)!=value) continue;
      offset=static_cast<uint64_t>(static_cast<int64_t>(value));
    }
    if(tag==3 && !offset) continue;
    if(indices) offset=i;
    auto* dest=p+4*valid_count++;
    dest[0]=uint32_t(address); dest[1]=uint32_t(address>>32);
    dest[2]=uint32_t(offset); dest[3]=uint32_t(offset>>32);
  }
  if(ivars(p,1+6*valid_count,valid_count)!=HEX_OK) return HEX_ERR_INVALID_ARG;
  p[6*n]=p[6*valid_count];
  return HEX_OK;
}

// REG-FIELD-PACKET (tests/wasm-auto-verify.test.mjs). Pages share a
// running ordinal per displacement. A duplicate ordinal across pages must
// reject the whole packet. Row 2^51 no longer has a safe JS byte offset.
static HexStatus field_packet(uint32_t* p,uint32_t size,uint32_t n,uint32_t keys) {
  const uint32_t start=2+((keys+1u)&~1u);
  if(!n || !keys || keys>65536 || start+5ull*n>size) return HEX_ERR_INVALID_ARG;
  const uint64_t vm=wide(p);
  auto* const counts=p+2;
  auto* const addresses=p+start;
  uint32_t at=start+2*n, used=0;
  while(at<size) {
    if(size-at<3) return HEX_ERR_INVALID_ARG;
    const uint64_t first=wide(p+at);
    const uint32_t rows=p[at+2];
    at+=3;
    if(rows>65536 || rows>n-used || rows>(size-at)/3 || first>=(1ull<<51)) return HEX_ERR_INVALID_ARG;
    for(uint32_t i=0;i<rows;++i,at+=3) {
      const uint32_t key=p[at]&65535, index=p[at]>>16, delta=p[at+1];
      const uint64_t row=first+delta;
      if(key>=keys || index>=4000 || index!=counts[key] || delta>=16384 || row>=(1ull<<51))
        return HEX_ERR_INVALID_ARG;
      ++counts[key];
      const uint64_t va=vm+4*row;
      addresses[2*used]=uint32_t(va);
      addresses[2*used+1]=uint32_t(va>>32);
      ++used;
    }
  }
  return used==n?HEX_OK:HEX_ERR_INVALID_ARG;
}

static HexStatus tail(uint32_t* p, uint32_t size) {
  if (size!=4) return HEX_ERR_INVALID_ARG;
  const uint64_t pc=wide(p), off=4ull*p[2];
  const uint32_t word=p[3];
  p[2]=0;
  uint64_t target=0;
  if (pc>UINT64_MAX-off || word>>26!=5 ||
      !hex_arm64_branch_imm26(word,pc+off,&target) || target==pc) return HEX_OK;
  p[0]=static_cast<uint32_t>(target);
  p[1]=static_cast<uint32_t>(target>>32);
  p[2]=1;
  return HEX_OK;
}

static HexStatus relocate(uint32_t* p, uint32_t size, uint32_t n) {
  // [start, thunk_start, tail_index, max_bytes, valid_words_mask, words...]
  if (n>13 || size!=7+n) return HEX_ERR_INVALID_ARG;
  const uint64_t pc=wide(p), thunk=wide(p+2), off=4ull*p[4];
  const uint32_t limit=p[5], mask=p[6];
  p[0]=0;
  if (pc>UINT64_MAX-off || off>limit) return HEX_OK;
  const uint64_t dst=pc+off;
  for (uint32_t i=0; i<n; ++i) {
    if (i>=12 || !(mask & (1u<<i)) || off+4ull*(i+1)>limit ||
        thunk>UINT64_MAX-4ull*i || dst>UINT64_MAX-4ull*i) return HEX_OK;
    const uint32_t w=p[7+i];
    uint64_t target=0;
    if ((w>>26)==5 || (w>>26)==37) {
      if (!hex_arm64_branch_imm26(w,thunk+4ull*i,&target)) return HEX_OK;
      const uint64_t here=dst+4ull*i;
      if ((target>here ? target-here>134217724u : here-target>134217728u) ||
          ((target-here)&3)) return HEX_OK;
      p[7+i]=(w&0xfc000000u) | (static_cast<uint32_t>((target-here)>>2)&0x03ffffffu);
    }
    if (w==0xd65f03c0u || w==0xd65f0bffu || w==0xd65f0fffu || w>>26==5 || i+1==n) {
      p[0]=i+1;
      break;
    }
  }
  return HEX_OK;
}

static HexStatus summarize(uint32_t* p, uint32_t size, uint32_t n, uint32_t slots) {
  if (3ull+4ull*n+slots!=size) return HEX_ERR_INVALID_ARG;
  auto* const flags=p+3+4*n;
  __builtin_memset(flags,0,slots*sizeof(uint32_t));
  uint32_t count=0;
  for (uint32_t i=0;i<n;++i) {
    auto* row=p+3+4*i;
    const uint32_t ci=row[0], mode=row[1], kind=row[2], found=row[3];
    if (ci>=slots || mode>2 || kind>2 || found>3) return HEX_ERR_INVALID_ARG;
    row[0]=(found & (mode ? mode : 3))!=0;
    count+=row[0];
    flags[ci]|=kind ? static_cast<uint32_t>((found & kind)!=0) : row[0];
  }
  p[0]=count;
  p[1]=n-count;
  p[2]=count!=0;
  return HEX_OK;
}

static HexStatus slot(uint32_t* p, uint32_t size) {
  if (size<8) return HEX_ERR_INVALID_ARG;
  const uint32_t getter=p[0], setter=p[1], measured=p[2], declared=p[3], width=p[4]?p[4]:8;
  const bool pointer=p[5]>=4 && p[5]<=9, legacy=p[6]!=0, conflict=p[7]!=0;
  p[0]=(getter&3)==3 ? ((getter&4)?100:75) : 0;
  p[1]=(setter&3)==3 ? ((setter&4)?100:70) : 0;
  p[2]=0;
  p[3]=size-8;
  p[4]=width;
  p[5]=p[0] || p[1];
  if (p[0] && measured && measured==declared && measured<=width && !conflict && !(legacy && pointer)) {
    p[2]=legacy ? 2 : 1;
    // The getter proof is appended before the measured storage upgrade.
    p[3]=size-7;
    for (uint32_t i=8;i<size;++i) if (p[i]==p[2]) { p[3]=i-8; break; }
  }
  return HEX_OK;
}

// A slot has eight fixed inputs followed by its existing evidence codes.
// Reuse the scalar proof and compact the first six result words per slot.
static HexStatus slots(uint32_t* p,uint32_t size,uint32_t n) {
  if(n>size/9) return HEX_ERR_INVALID_ARG;
  uint32_t at=0;
  for(uint32_t i=0;i<n;++i) {
    if(at>=size) return HEX_ERR_INVALID_ARG;
    const auto length=p[at++];
    if(length>size-at || slot(p+at,length)!=HEX_OK) return HEX_ERR_INVALID_ARG;
    __builtin_memmove(p+i*6,p+at,6*sizeof(uint32_t));
    at+=length;
  }
  return at==size ? HEX_OK : HEX_ERR_INVALID_ARG;
}

struct Selector {
  const uint32_t* chars;
  uint32_t length;
  bool matches(const char* prefix, bool exact=false) const {
    uint32_t i=0;
    for (; prefix[i]; ++i) {
      if (i>=length) return false;
      uint32_t c=chars[i];
      if (c>='A' && c<='Z') c+=32;
      if (c!=static_cast<uint32_t>(prefix[i])) return false;
    }
    return !exact || length==i;
  }
  int score(bool hit) const {
    static constexpr const char* verbs[]={"set","add","sub","inc","dec","update","apply","consume",
      "gain","use","reset","recover","heal","damage","take","spend","earn"};
    int result=hit ? 3 : 0;
    for (const auto* verb:verbs) if (matches(verb)) { result+=2; break; }
    if (matches("init",true) || matches("initwith") || matches("init:") || matches("copywith") ||
        matches("encodewith") || matches("dealloc",true) || matches("description",true) ||
        matches("isequal",true) || matches("isequal:",true) || matches("hash",true)) result-=3;
    return result;
  }
};

static HexStatus pick(uint32_t* p, uint32_t size, uint32_t n) {
  if (size<4 || n>(size-4)/3) return HEX_ERR_INVALID_ARG;
  const uint32_t getter=p[0], setter=p[1];
  uint32_t at=4, count=0, order[3]{};
  int scores[3]{};
  for (uint32_t i=0; i<n; ++i) {
    if (size-at<3) return HEX_ERR_INVALID_ARG;
    const uint32_t addr=p[at], hit=p[at+1], len=p[at+2];
    at+=3;
    if (len>size-at) return HEX_ERR_INVALID_ARG;
    const Selector sel{p+at,len};
    at+=len;
    if (!addr || addr==getter || addr==setter || !len) continue;
    const int score=sel.score(hit!=0);
    uint32_t j=0;
    while (j<count && scores[j]>=score) ++j;
    if (j>=3) continue;
    if (count<3) ++count;
    for (uint32_t k=count-1; k>j; --k) {
      order[k]=order[k-1];
      scores[k]=scores[k-1];
    }
    order[j]=i;
    scores[j]=score;
  }
  if (at!=size) return HEX_ERR_INVALID_ARG;
  p[0]=count;
  for (uint32_t i=0;i<count;++i) p[1+i]=order[i];
  return HEX_OK;
}

} // namespace hex::verify::accessor_batch

extern "C" HEX_WASM_EXPORT("hex_auto_accessor")
HexStatus hex_auto_accessor(uint32_t* buf, uint32_t bytes, uint32_t cmd, uint32_t n, uint32_t arg) {
  using namespace hex::verify::accessor_batch;
  if (!hex::verify::valid(buf,bytes)) return HEX_ERR_INVALID_ARG;
  const uint32_t size=bytes/4;
  switch (cmd) {
    case 1: return table(buf,size,n,arg);
    case 2: return tail(buf,size);
    case 3: return relocate(buf,size,n);
    case 4: return summarize(buf,size,n,arg);
    case 5: return slot(buf,size);
    case 6: return pick(buf,size,n);
    case 7:
      if (size!=3) return HEX_ERR_INVALID_ARG;
      buf[0]=buf[0]?100:0;
      buf[1]=buf[0] && buf[1]?100:0;
      buf[2]=buf[0] && buf[2]?80:0;
      return HEX_OK;
    case 8: return ivars(buf,size,n);
    case 9: return slots(buf,size,n);
    case 10: return arg<=1?snapshot(buf,size,n,arg!=0):HEX_ERR_INVALID_ARG;
    case 11: return field_packet(buf,size,n,arg);
    default: return HEX_ERR_INVALID_ARG;
  }
}
