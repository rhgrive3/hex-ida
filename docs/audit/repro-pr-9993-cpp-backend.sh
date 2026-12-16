#!/usr/bin/env bash
# Rebuild the one changed backend TU over each matching base. An optional
# argument identifies an offline directory containing <rev>/cpp trees.
set -euo pipefail
cd "$(dirname "$0")/../.."
tmp=$(mktemp -d)
trap 'rm -rf "$tmp"' EXIT
export ASAN_OPTIONS=detect_leaks=0
flags=(-std=c++20 -O0 -fno-omit-frame-pointer -fno-sanitize-recover=all -fsanitize=address,undefined -no-pie -ffunction-sections -fdata-sections -Wl,--gc-sections)
for batch in 4 7 8 9 0; do
  phases=(0 1)
  case $batch in
    4) base=fd1781379; source=72ed8f6a483e;;
    7) base=64aa023df; source=53890d15dd9f;;
    8) base=7fd4d3082; source=bdb70d2b81c6;;
    9) base=a9730140e; source=a38f600c5983;;
    0) phases=(2);;
  esac
  prefix=${1:-}
  if [[ $batch != 0 && $# == 0 ]]; then
    prefix=$tmp
    mkdir -p "$tmp/$base" "$tmp/$source/cpp/src/decompiler/ir"
    git archive "$base" cpp/include cpp/src/abi cpp/src/analysis cpp/src/cfg cpp/src/decompiler cpp/src/semantics/resident_ir.hpp | tar -x -C "$tmp/$base"
    git show "$source:cpp/src/decompiler/ir/ir_c_backend.cpp" > "$tmp/$source/cpp/src/decompiler/ir/ir_c_backend.cpp"
  fi
  src=$prefix/$base/cpp/src
  if [[ $batch == 0 ]]; then src=cpp/src; fi
  deps=("$src"/decompiler/ir/{ir_ctype_bridge,c_printer,ir_expr_simplify,ir_naming,ir_structurer,ir_objc_swift,ir_type_env}.cpp
        "$src"/decompiler/{user_context,mba_simplifier}.cpp "$src"/analysis/{til_engine,type_arena}.cpp)
  objs=()
  for dep in "${deps[@]}"; do
    obj="$tmp/$(basename "$dep").o"
    "${CXX:-g++}" "${flags[@]}" -I"$src" -I"$src/../include" -c "$dep" -o "$obj"
    objs+=("$obj")
  done
  for phase in "${phases[@]}"; do
    impl=$src
    if [[ $phase == 1 ]]; then impl=$prefix/$source/cpp/src; fi
    "${CXX:-g++}" "${flags[@]}" -DPHASE="$phase" -DBATCH="$batch" -I"$src" -I"$src/../include" \
      docs/audit/repro-pr-9993-cpp-backend.cpp "$impl/decompiler/ir/ir_c_backend.cpp" "${objs[@]}" -o "$tmp/probe"
    "$tmp/probe" > "$tmp/out"
    grep '^//' "$tmp/out"
  done
done
printf '#include <stdint.h>\n#include <assert.h>\n' > "$tmp/live.c"
cat "$tmp/out" >> "$tmp/live.c"
cat >> "$tmp/live.c" <<'C'
// Independent carry decomposition, not the printer's 128-bit expression.
static uint64_t high_product(uint64_t x, uint64_t y) {
  uint64_t a=x>>32, b=(uint32_t)x, c=y>>32, d=(uint32_t)y;
  uint64_t middle=a*d+(b*d>>32);
  return a*c+(middle>>32)+(((uint32_t)middle+b*c)>>32);
}
static void check(uint64_t x, uint64_t y) {
  uint32_t a=x, b=y, s=b&31u;
  int64_t i=(int32_t)a, j=(int32_t)b;
  uint32_t signed_shift=(a&0x80000000U)?~(~a>>s):(a>>s);
  assert(asr(x,y)==signed_shift && lsr(x,y)==(a>>s));
  assert(udiv(x,y)==(b?a/b:0) && sdiv(x,y)==(j?(uint32_t)(i/j):0));
  assert(slt(x,y)==(i<j) && ult(x,y)==(a<b));
  assert(scvt(x)==(double)i && ucvt(x)==(double)a);
  assert(sext8(x)==(uint64_t)(int8_t)a && zext8(x)==(uint8_t)a);
  assert(sext16(x)==(uint64_t)(int16_t)a && zext16(x)==(uint16_t)a);
  assert(sext32(x)==(uint64_t)i && zext32(x)==a);
  uint64_t hi=high_product(x,y);
  assert(mullo(x,y)==x*y && umulhi(x,y)==hi);
  assert(smulhi(x,y)==hi-((x>>63)?y:0)-((y>>63)?x:0));
}
int main(void) {
  const uint64_t bounds[]={0,1,2,3,7,15,31,32,63,64,127,128,255,256,32767,32768,
      65535,65536,INT32_MAX,1ULL<<31,UINT32_MAX,1ULL<<32,INT64_MAX,1ULL<<63,UINT64_MAX};
  _Static_assert(sizeof(bounds)/sizeof(bounds[0])==25,"boundary count");
  for(unsigned i=0;i<25;i++) for(unsigned j=0;j<25;j++) check(bounds[i],bounds[j]);
  uint64_t r=0x123456789abcdef0ULL;
  for(unsigned i=0;i<4096;i++) {
    uint64_t x=r;
    r^=r<<13; r^=r>>7; r^=r<<17;
    check(x,r);
  }
  uint32_t words[32];
  for(unsigned i=0;i<32;i++) words[i]=73u+41u*i;
  for(unsigned i=0;i<16;i++) {
    assert(idx(words,i)==words[2*i]);
    assert(field((uintptr_t)words,i)==words[2*i+1]);
  }
  assert(stack16()==42 && stack_min()==42);
  for(unsigned n=1;n<=49;n++) {
    assert(rotate(n)==100+(n-1)%12);
    assert(entry_swap(n)==100+(n-1)%3);
    assert(rotate_add(n)==100+(n-1)%2+3*(n-1));
  }
}
C
gcc -std=gnu11 -O2 -fsanitize=undefined -fno-sanitize-recover=all "$tmp/live.c" -o "$tmp/check"
timeout 10 "$tmp/check"
clang -std=gnu11 -O2 "$tmp/live.c" -o "$tmp/check"
timeout 10 "$tmp/check"
echo "GCC/UBSan + Clang: 4721 GP pairs, 32 indexed loads, 147 cyclic PHIs, 2 stack cases PASS"
# The driver checks both exact signed/unsigned cast sequences. For every
# product bit pattern the logical shift and narrowing equal high extraction.
# A mutant that merely truncates must disagree for some product.
result=$(z3 -in -T:15 <<'SMT'
(set-logic QF_BV)
(declare-const p (_ BitVec 128))
(define-fun spec () (_ BitVec 64) ((_ extract 127 64) p))
(push)
(assert (distinct spec ((_ extract 63 0) (bvlshr p (_ bv64 128)))))
(check-sat)
(pop)
(assert (distinct spec ((_ extract 63 0) p)))
(check-sat)
SMT
)
[[ "$result" == $'unsat\nsat' ]]
echo 'All 128-bit product patterns: high-half extraction UNSAT; low-half mutant SAT'
