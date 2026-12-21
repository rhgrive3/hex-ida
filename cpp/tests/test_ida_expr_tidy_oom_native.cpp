// Native OOM regression; canonical runner provides fault-injection linkage.
#include <cassert>
#include <cstdint>
#include <cstdio>
#include <string>
#include <vector>

#include "hex_ida_expr.hpp"
#include "decompiler/ida_style_common.hpp"
#include "hex_type_system.hpp"


#include <limits>
static uint32_t allocation_limit=UINT32_MAX, allocation_calls=0, rejected=0;
static uint64_t digest=0;
extern "C" uint8_t* hex_test_limited_bump_alloc(uint32_t slot,uint32_t bytes,uint32_t align) {
  if(slot==HEX_ARENA_SLOT_VOLATILE_A && allocation_calls++>=allocation_limit){++rejected;return nullptr;}
  return hex_type_arena_bump_alloc(slot,bytes,align);
}
static uint64_t hash_bytes(uint64_t h,const void* ptr,size_t n){
  const auto* p=static_cast<const unsigned char*>(ptr);
  for(size_t i=0;i<n;i++){h^=p[i];h*=1099511628211ULL;}return h;
}
static int32_t capture_tidy(const HexExprTidyArgs& args){
  const int32_t rc=hex_expr_tidy_function(&args);
  digest=1469598103934665603ULL;
  const uint32_t n=*args.out_edit_count;
  assert(n<=args.out_edits_cap);
  if(rc<0){assert(n==0);return rc;}
  digest=hash_bytes(digest,&n,sizeof(n));
  for(uint32_t i=0;i<n;i++){
    const auto& e=args.out_edits[i];
    digest=hash_bytes(digest,&e,sizeof(e));
    assert(e.new_code_off<=args.out_code_cap && e.new_code_len<=args.out_code_cap-e.new_code_off);
    digest=hash_bytes(digest,args.out_code_buf+e.new_code_off,e.new_code_len);
  }
  return rc;
}
template<class Fn> static void verify_injection(const char* name,Fn fn){
  allocation_limit=UINT32_MAX;allocation_calls=rejected=0;
  const int32_t ok=fn();const uint64_t expected=digest;const uint32_t count=allocation_calls;
  assert(ok>=0 && count>0 && rejected==0);
  unsigned oom=0,recovered=0;
  for(uint32_t i=0;i<=count;i++){
    allocation_limit=i;allocation_calls=rejected=0;
    const int32_t rc=fn();
    if(rc==-static_cast<int32_t>(HEX_ERR_OOM)){assert(rejected>0);++oom;}
    else {assert(rc==ok && digest==expected);++recovered;}
    // Reset/rewind must not poison the next ordinary call.
    allocation_limit=UINT32_MAX;allocation_calls=rejected=0;
    assert(fn()==ok && digest==expected && rejected==0);
  }
  assert(oom>0 && recovered>0);
  std::printf("%s: calls=%u injected_oom=%u success=%u PASS\n",name,count,oom,recovered);
}

static int32_t run_tidy_case(uint32_t pad_stmts, uint32_t mod_stmts, bool include_for) {
  std::string text_buf;
  const std::string sig = "int f(unsigned int a, unsigned int b)";
  const uint32_t sig_off = static_cast<uint32_t>(text_buf.size());
  text_buf += sig;
  const std::string ret = "int";
  const uint32_t ret_off = static_cast<uint32_t>(text_buf.size());
  text_buf += ret;

  std::vector<HexExprTidyRec> recs;
  auto add_rec = [&](uint8_t flags, const std::string& s) {
    HexExprTidyRec r{};
    r.code_off = static_cast<uint32_t>(text_buf.size());
    r.code_len = static_cast<uint32_t>(s.size());
    r.flags = flags;
    text_buf += s;
    recs.push_back(r);
  };

  add_rec(HEX_EXPR_REC_IS_DECL, "unsigned int x;");
  for (uint32_t i = 0u; i < pad_stmts; ++i) {
    add_rec(0u, "x = (unsigned int)((a + b) + (a ^ b));");
  }
  for (uint32_t i = 0u; i < mod_stmts; ++i) {
    add_rec(0u, "x = (unsigned int)((a + b) - (a * b) + (a ^ b));");
  }
  if (include_for) {
    add_rec(0u, "for (x = 0u; x < (unsigned int)(a + b); x = (unsigned int)(x + 1u)) {");
    add_rec(0u, "  x = (unsigned int)((a + b) ^ (a - b));");
    add_rec(0u, "}");
  }

  std::vector<HexExprTidyEdit> out_edits(recs.size() + 16u);
  std::vector<char> out_code(text_buf.size() * 4u + 65536u);
  uint32_t out_edit_count = 0u;

  HexExprTidyArgs args{};
  args.text_buf = text_buf.data();
  args.text_buf_len = static_cast<uint32_t>(text_buf.size());
  args.sig_off = sig_off;
  args.sig_len = static_cast<uint32_t>(sig.size());
  args.ret_off = ret_off;
  args.ret_len = static_cast<uint32_t>(ret.size());
  args.recs = recs.data();
  args.rec_count = static_cast<uint32_t>(recs.size());
  args.out_edits = out_edits.data();
  args.out_edits_cap = static_cast<uint32_t>(out_edits.size());
  args.out_code_buf = out_code.data();
  args.out_code_cap = static_cast<uint32_t>(out_code.size());
  args.out_edit_count = &out_edit_count;

  return capture_tidy(args);
}


// REG-IDA-CALL-ARGUMENT-LOSS: preserve emitter evidence when a temporary
// with a masked call is folded into its sole consumer.
static void test_call_argument_loss_notes() {
  using namespace hex_style;
  VolatileArena arena(HEX_ARENA_SLOT_VOLATILE_B);
  StyleCtx ctx(arena, 0, 50000, 0, 4, 1);
  Str supplied[] = {str_c("/* arguments unknown */"), str_c("/* , additional arguments unknown */"),
                    str_c("/* varargs unknown */"), str_c("/* , varargs unknown */"),
                    str_c("/* ordinary */"), str_c("\"/* arguments unknown */\"")};
  const auto pos = ctx.push_lits_copy(supplied, 6);
  const auto before = ctx.make_rec(1, 1, str_c("original"), pos, 6, {});
  auto after = ctx.make_rec(2, 1, str_c("folded"), 0, 0, {});
  assert(ctx.append_rec_lits_from(after, before, true));
  assert(after.lit_count == 6u);
  for (uint16_t i = 0u; i < 4u; ++i) assert(ctx.lits_pool[after.lit_start + i].eq(supplied[i]));
  assert(ctx.lits_pool[after.lit_start + 4].empty());
  assert(ctx.lits_pool[after.lit_start + 5].eq(supplied[5]));
}

int main() {
  test_call_argument_loss_notes();
  assert(hex_type_arena_init()==HEX_OK);
  struct PinpointSpec {
    const char* name;
    std::string sig;
    std::vector<std::pair<std::string, std::string>> params;
    std::vector<std::string> decls;
    std::string payload;
  };
  auto run_pinpoint_case = [&](const PinpointSpec& sp, uint32_t target_nodes) -> int32_t {
    std::string text_buf;
    auto add_str = [&](const std::string& s, uint32_t* off, uint32_t* len) {
      *off = static_cast<uint32_t>(text_buf.size());
      *len = static_cast<uint32_t>(s.size());
      text_buf += s;
    };
    uint32_t sig_off = 0u, sig_len = 0u, ret_off = 0u, ret_len = 0u;
    add_str(sp.sig, &sig_off, &sig_len);
    add_str("int", &ret_off, &ret_len);

    std::vector<HexExprTidyKv> params;
    for (const auto& kv : sp.params) {
      HexExprTidyKv v{};
      add_str(kv.first, &v.key_off, &v.key_len);
      add_str(kv.second, &v.val_off, &v.val_len);
      params.push_back(v);
    }

    std::vector<HexExprTidyRec> recs;
    auto add_rec = [&](uint8_t flags, const std::string& s) {
      HexExprTidyRec r{};
      add_str(s, &r.code_off, &r.code_len);
      r.flags = flags;
      recs.push_back(r);
    };
    for (const auto& d : sp.decls) add_rec(HEX_EXPR_REC_IS_DECL, d);

    std::string chunk = "y = a";
    for (int i = 0; i < 31; ++i) chunk += " + b";
    chunk += ";";
    const uint32_t chunks = target_nodes / 129u;
    const uint32_t rem = target_nodes % 129u;
    for (uint32_t i = 0u; i < chunks; ++i) add_rec(0u, chunk);
    for (uint32_t i = 0u; i < rem; ++i) add_rec(0u, "a;");
    add_rec(0u, sp.payload);

    std::vector<HexExprTidyEdit> out_edits(recs.size() + 32u);
    std::vector<char> out_code(text_buf.size() * 4u + 65536u);
    uint32_t out_edit_count = 0u;

    HexExprTidyArgs args{};
    args.text_buf = text_buf.data();
    args.text_buf_len = static_cast<uint32_t>(text_buf.size());
    args.sig_off = sig_off;
    args.sig_len = sig_len;
    args.ret_off = ret_off;
    args.ret_len = ret_len;
    args.params = params.empty() ? nullptr : params.data();
    args.param_count = static_cast<uint32_t>(params.size());
    args.recs = recs.data();
    args.rec_count = static_cast<uint32_t>(recs.size());
    args.out_edits = out_edits.data();
    args.out_edits_cap = static_cast<uint32_t>(out_edits.size());
    args.out_code_buf = out_code.data();
    args.out_code_cap = static_cast<uint32_t>(out_code.size());
    args.out_edit_count = &out_edit_count;

    return capture_tidy(args);
  };

  const PinpointSpec specs[] = {
      {"eq_mask_strip",
       "int f(int a, int b)",
       {{"a", "int"}, {"b", "int"}},
       {"int x;", "int y;"},
       "x = (((unsigned int)a & 255) == 0);"},
      {"self_call_tern_sink",
       "int f(unsigned int a, unsigned int b)",
       {{"a", "unsigned int"}, {"b", "unsigned int"}},
       {"int x;", "int y;", "int c;", "int d;"},
       "x = f((a ? (unsigned int)c : d), b);"},
  };

  verify_injection("modular",[]{return run_tidy_case(2u,1u,false);});
  verify_injection("for-loop",[]{return run_tidy_case(2u,1u,true);});
  for(const auto& sp:specs)verify_injection(sp.name,[&]{return run_pinpoint_case(sp,0u);});
  // Preserve the original large-input repro shapes without punishing future
  // allocation optimizations. Real OOM behavior is forced above at each
  // allocation boundary, regardless of input size or physical arena capacity.
  allocation_limit=UINT32_MAX;
  const int32_t oom_error=-static_cast<int32_t>(HEX_ERR_OOM);
  auto verify_stress=[&](const char* name,auto fn) {
    allocation_calls=rejected=0; const int32_t rc=fn();
    assert(rc>=0 || rc==oom_error);
    std::printf("stress %s: rc=%d\n",name,rc);
  };
  verify_stress("1500-statement original",[]{return run_tidy_case(1500u,0u,false);});
  verify_stress("3000-statement modular/for",[]{return run_tidy_case(3000u,1u,true);});
  for(const auto& sp:specs)verify_stress(sp.name,[&]{return run_pinpoint_case(sp,80000u);});
  return 0;
}
