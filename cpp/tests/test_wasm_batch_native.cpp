#include <cassert>
#include <cstdint>
#include <cstring>
#include <cstdio>

extern "C" int32_t hex_worker_strings(uint32_t*, uint32_t, uint32_t);
extern "C" int32_t hex_ida_mask_lines(uint32_t*, uint32_t, uint32_t, uint32_t);
extern "C" int32_t hex_ida_references(uint32_t*, uint32_t, uint32_t, uint32_t, uint32_t, uint32_t);
extern "C" int32_t hex_auto_structure(uint32_t*, uint32_t, uint32_t, uint32_t, uint32_t, uint32_t);

extern "C" int32_t hex_discovery_records(uint32_t*,uint32_t,uint32_t,uint64_t,uint64_t,uint64_t,uint64_t);

int main() {
  alignas(8) uint32_t data[2048]{};
  auto* bytes = reinterpret_cast<char*>(data);
  data[0]=14; data[1]=3; data[2]=14; data[3]=10;
  std::memcpy(bytes+64, "abc\0X\0Y\0Z\0A\0\0\0", 14);
  assert(hex_worker_strings(data, 63, 0)<0);
  assert(hex_worker_strings(data, 96, 0)<0);
  assert(hex_worker_strings(data, sizeof(data), 0)==1);
  assert(data[24]==0 && data[25]==3 && data[26]==3);
  assert(hex_worker_strings(data, sizeof(data), 1)==1);
  assert(data[24]==4 && (data[25]>>2)==8 && !(data[25]&1));
  data[7]=15;
  assert(hex_worker_strings(data, sizeof(data), 1)<0);

  std::memset(data, 0, sizeof(data));
  std::memcpy(bytes+48, "x\0f(\"ab\")\0", 10);
  assert(hex_ida_mask_lines(data, sizeof(data), 2, 9)<0);
  assert(hex_ida_mask_lines(data, sizeof(data), 2, 10)==0);
  assert(data[1]==1 && data[3]==0 && data[9]==1);
  assert(data[data[8]/4]==52 && data[data[8]/4+1]==4);
  assert(hex_ida_mask_lines(data, 64, 65537, 0)<0);

  std::memset(data, 0, sizeof(data));
  data[3]=8;
  std::memcpy(bytes+40,"__hex_fn__hex_fn\0/* __hex_fn */\0",32);
  assert(hex_ida_references(data, sizeof(data), 1, 8, 24, 1)==0);
  assert(data[7]==1);
  data[2]=9;
  assert(hex_ida_references(data, sizeof(data), 1, 8, 24, 1)<0);

  std::memset(data, 0, sizeof(data));
  assert(hex_auto_structure(data, 8, 13, 1, 1, 0)<0);
  assert(hex_auto_structure(data, 8, 14, 1, 1, 0)<0);
  data[8]=42; data[11]=512; data[12]=1;
  assert(hex_auto_structure(data, 56, 13, 1, 1, 0)==0);
  assert(data[0]==1 && data[2]==42 && data[7]==115);
  // REG-DISCOVERY-TAIL: 0..8 is exact. Its branch at 4 proves 32.
  // The following terminal at 48 has an incoming edge from outside.
  std::memset(data,0,sizeof(data));
  data[2]=4; data[3]=32; data[4]=8; data[5]=48|2;
  data[6]=8; data[7]=1;
  assert(hex_auto_structure(data,52,15,2,2,64)<0);
  assert(hex_auto_structure(data,56,15,2,2,64)==0);
  assert(data[0]==4 && data[2]==0 && data[3]==8 && data[4]==32 && data[5]==48);
  assert(hex_auto_structure(data,8,15,0,200001,64)<0);
  assert(hex_auto_structure(data,8,16,3,0,0)<0);
  std::memset(data,0,sizeof(data));
  data[0]=20; data[1]=20; data[8]=0x8000000c; data[9]=1; data[12]=8;
  assert(hex_discovery_records(data,64,0,0x1000,0,0x1000,0x2000)==1);
  assert(data[3]==20 && data[14]==0x1018);
  assert(hex_discovery_records(data,56,0,0x1000,0,0x1000,0x2000)<0);
  assert(hex_discovery_records(data,32,1,0,0,0,0)<0);
  data[1]=21;
  assert(hex_discovery_records(data,64,2,0,0,0,0)<0);
  data[0]=8;data[1]=1;data[2]=1;
  assert(hex_discovery_records(data,48,3,0,0,0,0)==1);
  assert(data[4]==1 && data[10]==0x8000000c && data[11]==1);
  // REG-DISCOVERY-EH: malformed ranges, overlong signed fields, short
  // record pages, and output exhaustion cannot escape a borrowed arena.
  std::memset(data,0,sizeof(data));
  data[0]=20; data[8]=0xe0010010; data[11]=4;
  assert(hex_discovery_records(data,56,9,0x1000,0,0x1000,0x2000)<0);
  assert(hex_discovery_records(data,64,9,0x1000,0,0x1000,0x2000)==1);
  assert(data[3]==48 && data[4]==13 && data[14]==0x1010);
  data[0]=40;data[2]=8;data[8]=0;data[9]=0x2009;
  std::memset(bytes+40,0x80,32);
  assert(hex_discovery_records(data,88,6,0,0,0,0)==0);
  uint32_t seed=123;
  for (uint32_t i=0;i<5000;++i) {
    const uint32_t n=i%160;
    for (uint32_t j=0;j<48;++j) data[8+j]=(seed=1664525u*seed+1013904223u);
    for (uint32_t op=4;op<=10;++op) {
      data[0]=n;data[1]=op==4 ? n/2:op==8 ? i%16:n;data[2]=(i&1)?4:8;
      const uint32_t size=32+n+i%88;
      const auto count=hex_discovery_records(data,size,op,0x1000,0,n,op==8 ? n:0);
      assert(count<0 || uint32_t(count)*8+32+n<=size);
    }
  }
  std::puts("WASM batch boundaries passed");
}
