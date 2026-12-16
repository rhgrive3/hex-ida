// PR #9993 rows 64/66. Compile against each batch via the sibling script.
// Only canonical widths and normal GP multiplies, no flag-producing operations.
#include <cassert>
#include <cstdio>
#include <cstring>
#include <initializer_list>
#include "decompiler/ir/ir_expr_simplify.hpp"

using namespace hex::decompiler::ir;
struct IR {
  IrInst a[64]{};
  uint32_t n = 0;
  uint32_t add(IrOp op, uint8_t w, uint32_t x=kNoVal, uint32_t y=kNoVal, uint64_t imm=0) {
    assert(n < 64);
    auto& i = a[n];
    i.op = op; i.width = w; i.src0 = x; i.src1 = y;
    i.src2 = i.mem_token = i.slot = kNoVal;
    i.reg_class = REG_CLASS_GP; i.block = 0; i.imm = imm;
    return n++;
  }
  uint32_t c(uint64_t v, uint8_t w=64) {return add(OP_CONST,w,kNoVal,kNoVal,v);}
  void run(bool magic=false, BlockTerm* term=nullptr) {
    ExprSimplifyConfig cfg{};
    cfg.enable_mba = cfg.enable_ptr_analysis = cfg.enable_nzcv_fold = false;
    cfg.enable_algebraic = !magic;
    cfg.enable_magic_div = magic;
    cfg.max_iterations = 1;
    simplify_ir_expressions(a,&n,64,term,term ? 1 : 0,&cfg,nullptr,nullptr);
  }
};

// B7: require the actual widened multiply's input to fit a 32-bit word;
// don't strip a narrow ZEXT or COPY when the raw dividend loses bits.
static void unsigned_division() {
  unsigned matched = 0, in_order = 0;
  for (unsigned kind = 0; kind < 6; ++kind) {
    IR b;
    const auto x = b.add(OP_PARAM,kind == 0 || kind == 4 ? 64 : 32);
    const auto raw = kind < 2 ? x : b.add(kind == 2 ? OP_SEXT : kind == 4 ? OP_COPY : OP_ZEXT,
                                          kind == 4 ? 32 : 64,x,kNoVal,kind == 5 ? 8 : 32);
    const auto mul = b.add(OP_MUL,64,raw,b.c(0xCCCCCCCDULL));
    const auto q = b.add(OP_LSR,64,mul,b.c(35));
    const auto before = b.n;
    MagicDivMatch md{};
    const bool ok = match_magic_div_mod(b.a,b.n,q,&md);
    b.run(true);
    const auto& i = b.a[q];
    if (PHASE != 0 && (kind == 0 || kind == 2)) {
      assert(!ok && i.op == OP_LSR && b.n == before);
      continue;
    }
    assert(ok && md.width == 32 && !md.is_signed && md.divisor == 10);
    assert(md.dividend == ((kind == 4 && PHASE != 0) || (kind == 5 && PHASE == 2) ? raw : x));
    assert(i.op == OP_UDIV && i.src0 == md.dividend && i.src1 < b.n);
    assert(b.a[i.src1].op == OP_CONST && b.a[i.src1].imm == 10);
    assert((i.src1 < q && b.n == before) == (PHASE != 0));
    ++matched;
    in_order += i.src1 < q;
  }
  std::fprintf(stderr,"64 phase=%d /10 accepted=%u/6 ordered=%u/%u\n",PHASE,matched,in_order,matched);

  // Reusing an operand is not legal when its other use is a terminator.
  IR b;
  auto x = b.add(OP_PARAM,32), m = b.c(0xCCCCCCCDULL);
  auto mul = b.add(OP_MUL,64,x,m), shift = b.c(35);
  auto q = b.add(OP_LSR,64,mul,shift);
  auto use = b.add(OP_ADD,64,mul,x);
  BlockTerm term{};
  term.op = TERM_RET;
  term.val = shift;
  b.run(true,&term);
  assert(b.a[term.val].imm == 35 && b.a[b.a[use].src0].op == OP_MUL);
  assert(b.a[q].op == (PHASE == 0 ? OP_UDIV : OP_LSR));
}

// B7: materializing the coefficient for x+x+...+x must not create a
// forward reference to an instruction missing from the block IR list.
static void mba() {
  for (uint8_t w : {32u,64u}) for (unsigned slot : {0u,1u,2u}) {
    IR b;
    auto x = b.add(OP_PARAM,w);
    if (slot) {
      auto c = b.c(0);
      b.a[c].dead = 1;
      b.a[c].block = slot == 1 ? 0 : 1;
    }
    auto root = x;
    for (int j=0; j<6; ++j) root = b.add(OP_ADD,w,root,x);
    IrInst before[64];
    std::memcpy(before,b.a,sizeof(b.a));
    const auto n = b.n;
    unsigned result = kNoVal;
    const bool ok = try_simplify_ir_mba(b.a,&b.n,64,root,&result);
    const auto& i = b.a[root];
    if (PHASE == 0 || slot == 1) {
      assert(ok && result == root && i.op == OP_MUL && i.src0 == x && i.width == w);
      assert(i.src1 < b.n && b.a[i.src1].op == OP_CONST && b.a[i.src1].imm == 7);
      if (PHASE == 2) {
        std::printf("(push)\n(declare-const x (_ BitVec %u))\n",w);
        std::printf("(assert (distinct (bvmul x (_ bv%u %u)) ",unsigned(b.a[i.src1].imm),w);
        std::puts("(bvadd x (bvadd x (bvadd x (bvadd x (bvadd x (bvadd x x))))))))\n(check-sat)\n(pop)");
      }
      assert((PHASE == 0) ? (i.src1 == n && b.n == n + 1)
                          : (i.src1 == 1 && b.n == n));
    } else {
      assert(!ok && b.n == n);
      assert(std::memcmp(b.a,before,b.n*sizeof(IrInst)) == 0);
    }
  }
}

static void signed_division() {
  unsigned matches = 0;
  for (bool good : {false,true}) {
    IR b;
    const auto x = b.add(OP_PARAM,32);
    const auto raw = b.add(good ? OP_SEXT : OP_ZEXT,64,x,kNoVal,32);
    const auto mul = b.add(OP_MUL,64,raw,b.c(0x55555556ULL));
    const auto hi = b.add(OP_ASR,64,mul,b.c(32));
    const auto sign = b.add(OP_LSR,32,x,b.c(31,32));
    const auto q = b.add(OP_ADD,32,hi,sign);
    MagicDivMatch md{};
    const bool ok = match_magic_div_mod(b.a,b.n,q,&md);
    assert(ok == (PHASE == 0 || good));
    if (ok) {
      assert(md.is_signed && md.width == 32 && md.divisor == 3 && md.dividend == x);
      ++matches;
    }
  }
  std::fprintf(stderr,"66 phase=%d signed /3 accepted=%u/2\n",PHASE,matches);
}

// Output SMT obligations from the ACTUAL post-simplification consumer. A
// narrowing COPY that is bypassed by the next 64-bit use loses its mask.
static void identities() {
  unsigned cases = 0, kept = 0;
  for (uint8_t src : {8u,16u,32u,64u}) for (uint8_t w : {8u,16u,32u,64u}) {
    if (src < w) continue;
    for (unsigned pattern = 0; pattern < 13; ++pattern) {
      IR b;
      auto x = b.add(OP_PARAM,src);
      auto z = b.c(0,w), one = b.c(1,w), v = kNoVal;
      const char* original = nullptr;
      switch (pattern) {
      case 0: v=b.add(OP_ADD,w,x,z); original="(bvadd x zero)"; break;
      case 1: v=b.add(OP_ADD,w,z,x); original="(bvadd zero x)"; break;
      case 2: v=b.add(OP_SUB,w,x,z); original="(bvsub x zero)"; break;
      case 3: v=b.add(OP_MUL,w,x,one); original="(bvmul x one)"; break;
      case 4: v=b.add(OP_MUL,w,one,x); original="(bvmul one x)"; break;
      case 5: v=b.add(OP_XOR,w,x,z); original="(bvxor x zero)"; break;
      case 6: v=b.add(OP_XOR,w,z,x); original="(bvxor zero x)"; break;
      case 7: v=b.add(OP_AND,w,x,x); original="(bvand x x)"; break;
      case 8: v=b.add(OP_OR,w,x,z); original="(bvor x zero)"; break;
      case 9: v=b.add(OP_OR,w,z,x); original="(bvor zero x)"; break;
      case 10: v=b.add(OP_OR,w,x,x); original="(bvor x x)"; break;
      case 11: v=b.add(OP_NOT,w,b.add(OP_NOT,w,x)); original="(bvnot (bvnot x))"; break;
      case 12: v=b.add(OP_NEG,w,b.add(OP_NEG,w,x)); original="(bvneg (bvneg x))"; break;
      }
      auto use = b.add(OP_ADD,64,v,b.c(9));
      b.run();
      const auto& i=b.a[v];
      assert(i.src0 == x && i.width == w && i.src1 == kNoVal && i.src2 == kNoVal);
      const bool masked = i.op == OP_ZEXT;
      assert(masked == (PHASE != 0 && src > w));
      assert(masked ? i.imm == w : i.op == OP_COPY);
      assert(b.a[use].src0 == (masked ? v : x));
      ++cases;
      kept += masked;
      if (PHASE == 2) {
        std::printf("(push)\n(declare-const x (_ BitVec %u))\n",src);
        std::printf("(define-fun zero () (_ BitVec %u) (_ bv0 %u))\n",src,src);
        std::printf("(define-fun one () (_ BitVec %u) (_ bv1 %u))\n",src,src);
        std::printf("(assert (distinct ((_ zero_extend %u) ((_ extract %u 0) %s)) ",64-w,w-1,original);
        if (masked) std::printf("((_ zero_extend %u) ((_ extract %u 0) x))",64-w,w-1);
        else std::printf("((_ zero_extend %u) x)",64-src);
        std::puts("))\n(check-sat)\n(pop)");
      }
    }
  }
  assert(cases == 130 && kept == (PHASE == 0 ? 0 : 78));
  std::fprintf(stderr,"66 phase=%d narrowing preserved=%u/78 among %u\n",PHASE,kept,cases);
}
int main() {
#if BATCH == 7 || PHASE == 2
  unsigned_division();
  mba();
#endif
#if BATCH == 9 || PHASE == 2
  signed_division();
  identities();
#endif
}
