#!/usr/bin/env python3
"""REG-IR-WINDEX. Check the production planner, then prove its address math.

For defined accesses within a single C array on two's-complement LP64, prove
byte-address equality modulo 2^64 for all base and register bits, including
dirty upper halves. The native probe enumerates every admitted metadata tuple
and exercises invalid neighbours. Extraction and pointer provenance are separate
backend preconditions, outside this arithmetic proof.

REG-SSA-MIXED-SIGN additionally checks every native (uint8_t mem_bytes,
uint16_t storage_bits) pair. For admitted signed loads, prove the offset
and sign extension of the unsigned element cast on LP64, assuming the
target compiler converts to signed by preserving the low bits.
"""
import os
from pathlib import Path
import subprocess
import tempfile

ROOT = Path(__file__).resolve().parents[2]
PROBE = r"""
#include <stdint.h>
#include <stdio.h>
#include "decompiler/ir/ir_subscript.hpp"
using namespace hex::decompiler::ir;
static_assert(kByteAddress == 0 && kUxtwIndex == 1 && kSxtwIndex == 2 && kPreviousSlot == 3);

int main() {
  // REG-INDEXED-SPLIT-SAVE. Check the production predicate, including
  // the exact end at SP, a one-byte overrun and rejected mask/scale bits.
  constexpr uint64_t masks[] = {0, 1, 5, INT32_MAX, 1ull << 31, UINT32_MAX, UINT64_MAX};
  constexpr uint64_t scales[] = {0, 1, 2, 3, 4, 5, 63, 64, UINT64_MAX};
  for (uint64_t mask : masks)
  for (uint64_t shift : scales)
  for (unsigned bytes = 0; bytes <= 16; ++bytes) {
    const bool valid = mask <= INT32_MAX && shift <= 4 &&
                       bytes && bytes <= 8 && !(bytes & (bytes - 1));
    const int64_t span = valid ? int64_t(mask * (1ull << shift) + bytes) : 1;
    const int64_t bases[] = {INT64_MIN, -span - 1, -span, 1 - span, 0, INT64_MAX};
    for (int64_t base : bases) {
      int64_t end = 0;
      bool ok = indexed_frame_end(base, mask, shift, bytes, end);
      if (ok != (valid && base <= -span) || (ok && end != base + span)) return 1;
    }
  }
  for (unsigned n = 0; n < 64u; ++n) {
    const uint64_t stride = 1ull << n;
    for (uint64_t s = stride - 1u; ; ++s) {
      const auto r = reversible_til_stride(s);
      if (r) printf("stride %u %llu %u\n", n, (unsigned long long)s, r);
      if (s == stride + 1u) break;
    }
  }
  for (unsigned bytes = 0; bytes <= UINT8_MAX; ++bytes)
  for (unsigned width = 0; width <= UINT16_MAX; ++width) {
    const unsigned bits = signed_load_cast_bits(bytes, width);
    if (bits) printf("load %u %u %u\n", bytes, width, bits);
  }
  constexpr unsigned sizes[] = {0,1,2,3,4,5,6,7,8,9,12,16,32,64,UINT32_MAX};
  constexpr unsigned shifts[] = {0,1,2,3,4,5,8,16,31,32,63,64,UINT32_MAX};
  constexpr unsigned widths[] = {0,1,8,16,31,32,33,63,64,65,128,UINT32_MAX};
  constexpr int64_t edges[] = {INT64_MIN, -4096, -512, 256, 512, INT64_MAX};
  for (unsigned size : sizes)
  for (unsigned shift : shifts)
  for (unsigned bits : widths)
  for (unsigned sign = 0; sign < 2; ++sign) {
    auto check = [&](int64_t delta) {
      const int plan = subscript_plan(size, shift, bits, sign != 0, delta);
      if (!plan) return;
      const int64_t index = plan == 3 && size ? negative_subscript(delta, size) : 0;
      printf("%u %u %u %u %lld %d %lld\n", size, shift, bits, sign,
             (long long)delta, plan, (long long)index);
    };
    for (int delta = -264; delta <= 8; ++delta) check(delta);
    for (int64_t delta : edges) check(delta);
  }
}
"""

with tempfile.TemporaryDirectory() as tmp:
    exe = Path(tmp) / "probe"
    subprocess.run([os.environ.get("CXX", "c++"), "-std=c++20", "-O2",
                    "-I", ROOT / "cpp/src", "-x", "c++", "-", "-o", exe],
                   input=PROBE, text=True, check=True, timeout=60)
    output = subprocess.check_output([exe], text=True, timeout=30)

# Compare the entire accepted set, so a missing rewrite also fails.
expected = set()
for shift in range(4):
    size = 1 << shift
    for sign in (0, 1):
        expected.add((size, shift, 32, sign, 0, 1 + sign))
    for delta in range(-256, 0, size):
        expected.add((size, 0, 0, 0, delta, 3))


def bv(n):
    return f"#x{n % (1 << 64):016x}"


mismatches = []
loads = {(size, size * 8, size * 8) for size in (1, 2, 4)}
strides = {(power, 1 << power) for power in range(32)}
for line in output.splitlines():
    if line.startswith("stride "):
        power, size, divisor = map(int, line.split()[1:])
        if size != divisor or not 1 <= size <= 2**31 or size & (size - 1):
            raise RuntimeError(f"invalid struct scale: {line}")
        if size != 1 << power:
            continue  # duplicate from adjacent boundary probes
        strides.remove((power, size))
        # PR #10139. Prove the exact signed byte displacement in 128 bits,
        # including discarded high X bits and INT64_MIN, for every TIL stride.
        offset = f"(bvshl x {bv(power)})"
        element = f"(bvsdiv (bvmul x {bv(size)}) {bv(divisor)})"
        wide = f"(bvmul ((_ sign_extend 64) {element}) (_ bv{size} 128))"
        mismatches.append(f"(distinct ((_ sign_extend 64) {offset}) {wide})")
        continue
    if line.startswith("load "):
        size, storage, bits = map(int, line.split()[1:])
        loads.remove((size, storage, bits))  # rejects any extra accepted pair
        # Machine load: shift the sign bit to bit 63, then ASR. C reads
        # the same unsigned object, converts at slot width and sign extends.
        shift = bv(64 - 8 * size)
        machine = f"(bvashr (bvshl x {shift}) {shift})"
        cast = f"((_ sign_extend {64 - bits}) ((_ extract {storage - 1} 0) x))"
        offset = "((_ zero_extend 32) y)"
        index = f"((_ zero_extend 32) (bvudiv y (_ bv{size} 32)))"
        scaled = f"(bvmul {index} {bv(size)})"
        aligned = f"(= (bvurem y (_ bv{size} 32)) (_ bv0 32))"
        mismatches.append(f"(or (distinct {machine} {cast}) "
                          f"(and {aligned} (distinct {offset} {scaled})))")
        continue
    size, shift, bits, sign, delta, plan, index = map(int, line.split())
    key = (size, shift, bits, sign, delta, plan)
    if key not in expected:
        raise RuntimeError(f"unexpected planner result: {line}")
    expected.remove(key)
    if bits == 32:
        # AArch64 extends W before shifting. Model the C cast independently.
        w = (f"(bvashr (bvshl x {bv(32)}) {bv(32)})" if sign
             else "(bvand x #x00000000ffffffff)")
        offset = f"(bvshl {w} {bv(shift)})"
        extend = "sign_extend" if plan == 2 else "zero_extend"
        element = f"((_ {extend} 32) ((_ extract 31 0) x))"
    else:
        offset, element = bv(delta), bv(index)
    scaled = f"(bvmul {element} {bv(size)})"
    # Even an offset congruent modulo 2^64 must select the same array
    # element. Check the signed displacement without wrap in 128 bits.
    wide = f"(bvmul ((_ sign_extend 64) {element}) (_ bv{size} 128))"
    mismatches.append(f"(or (distinct (bvadd base {offset}) (bvadd base {scaled})) "
                      f"(distinct ((_ sign_extend 64) {offset}) {wide}))")
if strides:
    raise RuntimeError(f"missing strides: {strides}")
if loads:
    raise RuntimeError(f"missing signed load widths: {loads}")
if expected:
    raise RuntimeError(f"missing planner result: {min(expected)}")

smt = f"""
(set-logic QF_BV)
(declare-const base (_ BitVec 64))
(declare-const x (_ BitVec 64))
(declare-const y (_ BitVec 32))
(assert (or {' '.join(mismatches)}))
(check-sat)
"""
proof = subprocess.run(["z3", "-in"], input=smt, text=True, capture_output=True,
                       timeout=30, check=True)
if proof.stdout.strip() != "unsat":
    raise RuntimeError(f"subscript counterexample or incomplete proof: {proof.stdout} {proof.stderr}")
print(f"REG-IR-WINDEX: {len(mismatches) - 35} native plans, address mismatch UNSAT")
print("PR #10139: 32 TIL strides, wrapped byte displacement mismatch UNSAT")
print("REG-SSA-MIXED-SIGN: 3 native widths, address and extension mismatch UNSAT")


# REG-INDEXED-SPLIT-SAVE. For any X or extended W index, the full
# half-open access stays inside the computed range and cannot touch a
# disjoint eight-byte save. IR provenance and address uses are checked
# separately by test_indexed_split_save in test_ir_c_backend_native.
frame_smt = """
(set-logic QF_BV)
(declare-const x (_ BitVec 64))
(declare-const m (_ BitVec 64))
(declare-const k (_ BitVec 64))
(declare-const b (_ BitVec 64))
(declare-const lo (_ BitVec 64))
(declare-const slot (_ BitVec 64))
(assert (bvule m (_ bv2147483647 64)))
(assert (bvule k (_ bv4 64)))
(assert (or (= b (_ bv1 64)) (= b (_ bv2 64)) (= b (_ bv4 64)) (= b (_ bv8 64))))
(define-fun y () (_ BitVec 64) (bvand x m))
(define-fun delta () (_ BitVec 64) (bvshl y k))
(define-fun hi () (_ BitVec 64) (bvadd lo (bvadd (bvshl m k) b)))
(define-fun first () (_ BitVec 64) (bvadd lo delta))
(define-fun last () (_ BitVec 64) (bvadd first b))
(assert (and (bvslt lo (_ bv0 64)) (bvsle hi (_ bv0 64)) (bvsle slot (bvneg (_ bv8 64)))))
(define-fun end () (_ BitVec 64) (bvadd slot (_ bv8 64)))
(assert (or (bvsle hi slot) (bvsle end lo)))
(assert (or (distinct y ((_ sign_extend 32) ((_ extract 31 0) y)))
            (distinct y ((_ zero_extend 32) ((_ extract 31 0) y)))
            (bvult (bvshl m k) delta) (bvslt first lo) (bvslt last first) (bvsgt last hi)
            (and (bvslt first end) (bvslt slot last))))
(check-sat)
"""
frame_proof = subprocess.run(["z3", "-in"], input=frame_smt, text=True, capture_output=True,
                             timeout=30, check=True)
if frame_proof.stdout.strip() != "unsat":
    raise RuntimeError(f"frame range counterexample or incomplete proof: {frame_proof.stdout} {frame_proof.stderr}")
print("REG-INDEXED-SPLIT-SAVE: native range boundaries, out-of-range access or save overlap UNSAT")
