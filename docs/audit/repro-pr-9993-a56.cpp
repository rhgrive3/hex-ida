// A56: ordinary presentation of named C types and typed field pointers.
// Compile from the repository root with a C++20 compiler:
// g++ -std=c++20 -O1 -Icpp/include -Icpp/src -ffunction-sections -fdata-sections -Wl,--gc-sections docs/audit/repro-pr-9993-a56.cpp cpp/src/decompiler/ir/{ir_ctype_bridge,ir_type_env}.cpp -o /tmp/hex-a56 && /tmp/hex-a56
#include <cstdio>
#include <cstring>
#include <string>
#include "decompiler/ir/ir_ctype_bridge.hpp"
using namespace hex::decompiler::ir;
static unsigned checked, passed;
static void probe(const char *category, unsigned depth, unsigned flag, TilTypeId tid, const std::string &spelling,
                  CTypeKind kind, unsigned bits, const char* custom="", int offset=-1, unsigned width=0, unsigned expectedDepth=1) {
 uint8_t buf[2048]; hex::Arena arena; arena.init_fixed(buf,sizeof(buf)); CAstBuilder builder(&arena);
 IrType t{};
 if(offset<0) {
  t=IrType::ptr(depth,spelling.c_str(),spelling.size(),tid,flag);
  expectedDepth=depth;
 }else{
  t=IrType::struct_offset_type(spelling.c_str(),spelling.size(),offset,width,tid,depth);
  t.is_const=flag;
 }
 const CType c=ctype_from_ir_type(builder,t);
 std::memset(t.name, 'X', sizeof(t.name));
 const bool pass=c.kind==kind && c.width_bits==bits && c.ptr_depth==expectedDepth && c.is_const==flag &&
                 (c.custom_name.empty()?(!*custom):c.custom_name==hex::StringView(custom));
 ++checked; passed += pass;
 std::printf("%s\t%d\t%u\t%u\t%u\t%u\t%u\t%u\t%u\t",category,pass,tid,depth,flag,c.kind,c.width_bits,c.ptr_depth,c.is_const);
 for(unsigned char ch:spelling) std::printf("%02x",ch);
 std::printf("\t");
 for(size_t i=0;i<c.custom_name.size();i++) std::printf("%02x",static_cast<unsigned char>(c.custom_name[i]));
 std::printf("\t%d\t%u\t%u\n",offset,width,expectedDepth);
}
int main(){
 for(unsigned f:{0u,1u}) for(unsigned d:{1u,2u,3u}){
  const std::string stars(d,'*');
  for(const char* label:{"Widget","Eigenconst","Myvolatile","Norestrict"}){
   probe("custom_plain",d,f,TIL_TYPE_UNKNOWN,label+stars,CTYPE_CUSTOM,0,label);
   for(const char* sep:{" ","\t","\r","\n","\v","\f"}){
    std::string q=std::string(label)+sep;
    for(const char* suffix:{"const","volatile","const volatile","volatile const"})
      probe("custom_qualified",d,f,TIL_TYPE_UNKNOWN,q+suffix+sep+stars+sep,CTYPE_CUSTOM,0,label);
    probe("custom_qualified",d,f,TIL_TYPE_UNKNOWN,q+stars+sep+"restrict"+sep,CTYPE_CUSTOM,0,label);
    probe("custom_qualified",d,f,TIL_TYPE_UNKNOWN,q+"const"+sep+stars+"restrict"+sep+"volatile",CTYPE_CUSTOM,0,label);
    probe("custom_qualified",d,f,TIL_TYPE_UNKNOWN,q+stars+"const"+sep,CTYPE_CUSTOM,0,label);
   }
  }
 }
 for(unsigned f:{0u,1u})for(const char* label:{"Widget","Record"}){
  for(unsigned b:{8u,16u,32u,64u}){
   for (TilTypeId tid:{TilTypeId(TIL_TYPE_UNKNOWN),TilTypeId(TIL_PACK_MIN)}){
    for(int off:{8,16}) probe("typed_field",1,f,tid,label,CTYPE_UINT,b,"",off,b);
    probe("named_base",1,f,tid,label,CTYPE_CUSTOM,0,label,0,b);
   }
   probe("named_value",0,f,TIL_PACK_MIN,label,CTYPE_CUSTOM,b,label,0,b,0);
  }
  probe("base_unspecified_width",1,f,TIL_TYPE_UNKNOWN,label,CTYPE_CUSTOM,0,label,0,0);
  probe("field_unspecified_width",1,f,TIL_TYPE_UNKNOWN,label,CTYPE_VOID,0,"",8,0);
 }
 std::fprintf(stderr, "A56: %u/%u type display records match\n", passed, checked);
 return checked == 1152 && passed == checked ? 0 : 1;
}

