#pragma once
#include "hex_abi.hpp"

// Freestanding wasm has no libm. Reduce to |log(m)| <= log(2)/2 for the
// atanh series, and to |r| <= log(2)/2 for exp. Split ln(2) so the reduction
// remains accurate at large integral exponents. No callback to host Math.
namespace hex::auto_math {
constexpr double ln2_hi = 0x1.62e42fee00000p-1;
constexpr double ln2_lo = 0x1.a39ef35793c76p-33;
inline double pow2(int k) {
  return __builtin_bit_cast(double, uint64_t(k + 1023) << 52);
}
inline double log(double x) {
  if (x == 0) return -__builtin_inf();
  if (x < 0) return __builtin_nan("");
  if (!__builtin_isfinite(x)) return x;
  int k = 0;
  if (x < 0x1p-1022) { x *= 0x1p54; k -= 54; }
  const uint64_t bits = __builtin_bit_cast(uint64_t, x);
  k += int(bits >> 52) - 1023;
  double m = __builtin_bit_cast(double, (bits & ((1ULL<<52)-1)) | (1023ULL<<52));
  if (m > 1.4142135623730951) { m *= 0.5; ++k; }
  const double d = m - 1, z = d / (2 + d);
  double p = 0;
  for (int j = 23; j >= 3; j -= 2) p = (1.0 / j + p) * z * z;
  // 2*z = d - z*d, avoiding loss of the leading term near one.
  return k * ln2_hi + (d + (k * ln2_lo + z * (2 * p - d)));
}
// The reduced exponential polynomial and compensation below follow
// Sun fdlibm e_exp.c (https://netlib.org/fdlibm/e_exp.c), matching the
// rounding used by V8 Math.exp for automatic confidence scores.
//
// Copyright (C) 1993 by Sun Microsystems, Inc. All rights reserved.
//
// Developed at SunPro, a Sun Microsystems, Inc. business.
// Permission to use, copy, modify, and distribute this
// software is freely granted, provided that this notice
// is preserved.
inline double exp(double x) {
  if (x > 709.782712893384) return __builtin_inf();
  if (x < -745.1332191019411) return 0;
  if (__builtin_isnan(x)) return x;
  if (__builtin_fabs(x) < 0x1p-28) return 1+x;
  const int k = int(x * 1.4426950408889634 + (x < 0 ? -0.5 : 0.5));
  const double high=x-k*ln2_hi,low=k*ln2_lo;
  const double r=high-low;
  const double square=r*r;
  const double correction=r-square*(1.66666666666666019037e-1
    + square*(-2.77777777770155933842e-3
    + square*(6.61375632143793436117e-5
    + square*(-1.65339022054652515390e-6
    + square*4.13813679705723846039e-8))));
  if (k==0) return 1-((r*correction)/(correction-2)-r);
  const double value=1-((low-(r*correction)/(2-correction))-high);
  if (k < -1022) return value * pow2(k + 64) * 0x1p-64;
  return k == 1024 ? (value * 2) * pow2(1023) : value * pow2(k);
}
} // namespace hex::auto_math
