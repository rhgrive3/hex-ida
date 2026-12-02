#ifndef HEX_ANALYSIS_ARM64_SOFTFLOAT_HPP
#define HEX_ANALYSIS_ARM64_SOFTFLOAT_HPP

#include <stdint.h>

namespace hex::arm64_sf {

// ARMv8 FPCR bit masks and rounding modes.
static constexpr uint32_t kFpcrRModeShift = 22u;
static constexpr uint32_t kFpcrRModeMask  = 3u << kFpcrRModeShift;
static constexpr uint32_t kFpcrFz16       = 1u << 19;  // Flush-to-zero for FP16
static constexpr uint32_t kFpcrFz         = 1u << 24;  // Flush-to-zero for FP32/FP64
static constexpr uint32_t kFpcrDn         = 1u << 25;  // Default NaN mode
static constexpr uint32_t kFpcrAhp        = 1u << 26;  // Alternative half-precision

enum RMode : uint32_t {
  kRModeRN = 0u,  // Round to Nearest, ties to Even
  kRModeRP = 1u,  // Round towards +Infinity
  kRModeRM = 2u,  // Round towards -Infinity
  kRModeRZ = 3u,  // Round towards Zero
};

// ARMv8 FPSR cumulative exception flag bits.
static constexpr uint32_t kFpsrIoc = 1u << 0;  // Invalid Operation
static constexpr uint32_t kFpsrDzc = 1u << 1;  // Divide by Zero
static constexpr uint32_t kFpsrOfc = 1u << 2;  // Overflow
static constexpr uint32_t kFpsrUfc = 1u << 3;  // Underflow
static constexpr uint32_t kFpsrIxc = 1u << 4;  // Inexact
static constexpr uint32_t kFpsrIdc = 1u << 7;  // Input Denormal

// ARMv8 NZCV flag bits produced by FCMP/FCMPE.
static constexpr uint32_t kNzcvN = 1u << 31;
static constexpr uint32_t kNzcvZ = 1u << 30;
static constexpr uint32_t kNzcvC = 1u << 29;
static constexpr uint32_t kNzcvV = 1u << 28;

// Default canonical quiet NaNs (ARMv8).
static constexpr uint16_t kDefaultNan16 = 0x7E00u;
static constexpr uint32_t kDefaultNan32 = 0x7FC00000u;
static constexpr uint64_t kDefaultNan64 = 0x7FF8000000000000ULL;

// Binary16 (IEEE-754 half precision)
uint16_t fadd16(uint16_t a, uint16_t b, uint32_t fpcr, uint32_t* fpsr);
uint16_t fsub16(uint16_t a, uint16_t b, uint32_t fpcr, uint32_t* fpsr);
uint16_t fmul16(uint16_t a, uint16_t b, uint32_t fpcr, uint32_t* fpsr);
uint16_t fdiv16(uint16_t a, uint16_t b, uint32_t fpcr, uint32_t* fpsr);
uint16_t fmadd16(uint16_t a, uint16_t b, uint16_t c, uint32_t fpcr, uint32_t* fpsr);
uint16_t fsqrt16(uint16_t a, uint32_t fpcr, uint32_t* fpsr);
uint16_t fabs16(uint16_t a);
uint16_t fneg16(uint16_t a);
uint16_t fmin16(uint16_t a, uint16_t b, uint32_t fpcr, uint32_t* fpsr);
uint16_t fmax16(uint16_t a, uint16_t b, uint32_t fpcr, uint32_t* fpsr);
uint16_t fminnm16(uint16_t a, uint16_t b, uint32_t fpcr, uint32_t* fpsr);
uint16_t fmaxnm16(uint16_t a, uint16_t b, uint32_t fpcr, uint32_t* fpsr);
uint32_t fcmp16(uint16_t a, uint16_t b, uint32_t fpcr, uint32_t* fpsr, bool signal_qnan);

// Binary32 (IEEE-754 single precision)
uint32_t fadd32(uint32_t a, uint32_t b, uint32_t fpcr, uint32_t* fpsr);
uint32_t fsub32(uint32_t a, uint32_t b, uint32_t fpcr, uint32_t* fpsr);
uint32_t fmul32(uint32_t a, uint32_t b, uint32_t fpcr, uint32_t* fpsr);
uint32_t fdiv32(uint32_t a, uint32_t b, uint32_t fpcr, uint32_t* fpsr);
uint32_t fmadd32(uint32_t a, uint32_t b, uint32_t c, uint32_t fpcr, uint32_t* fpsr);
uint32_t fsqrt32(uint32_t a, uint32_t fpcr, uint32_t* fpsr);
uint32_t fabs32(uint32_t a);
uint32_t fneg32(uint32_t a);
uint32_t fmin32(uint32_t a, uint32_t b, uint32_t fpcr, uint32_t* fpsr);
uint32_t fmax32(uint32_t a, uint32_t b, uint32_t fpcr, uint32_t* fpsr);
uint32_t fminnm32(uint32_t a, uint32_t b, uint32_t fpcr, uint32_t* fpsr);
uint32_t fmaxnm32(uint32_t a, uint32_t b, uint32_t fpcr, uint32_t* fpsr);
uint32_t fcmp32(uint32_t a, uint32_t b, uint32_t fpcr, uint32_t* fpsr, bool signal_qnan);

// Binary64 (IEEE-754 double precision)
uint64_t fadd64(uint64_t a, uint64_t b, uint32_t fpcr, uint32_t* fpsr);
uint64_t fsub64(uint64_t a, uint64_t b, uint32_t fpcr, uint32_t* fpsr);
uint64_t fmul64(uint64_t a, uint64_t b, uint32_t fpcr, uint32_t* fpsr);
uint64_t fdiv64(uint64_t a, uint64_t b, uint32_t fpcr, uint32_t* fpsr);
uint64_t fmadd64(uint64_t a, uint64_t b, uint64_t c, uint32_t fpcr, uint32_t* fpsr);
uint64_t fsqrt64(uint64_t a, uint32_t fpcr, uint32_t* fpsr);
uint64_t fabs64(uint64_t a);
uint64_t fneg64(uint64_t a);
uint64_t fmin64(uint64_t a, uint64_t b, uint32_t fpcr, uint32_t* fpsr);
uint64_t fmax64(uint64_t a, uint64_t b, uint32_t fpcr, uint32_t* fpsr);
uint64_t fminnm64(uint64_t a, uint64_t b, uint32_t fpcr, uint32_t* fpsr);
uint64_t fmaxnm64(uint64_t a, uint64_t b, uint32_t fpcr, uint32_t* fpsr);
uint32_t fcmp64(uint64_t a, uint64_t b, uint32_t fpcr, uint32_t* fpsr, bool signal_qnan);

// Format conversions (h / s / d)
uint32_t fcvt_f16_to_f32(uint16_t a, uint32_t fpcr, uint32_t* fpsr);
uint64_t fcvt_f16_to_f64(uint16_t a, uint32_t fpcr, uint32_t* fpsr);
uint16_t fcvt_f32_to_f16(uint32_t a, uint32_t fpcr, uint32_t* fpsr);
uint64_t fcvt_f32_to_f64(uint32_t a, uint32_t fpcr, uint32_t* fpsr);
uint16_t fcvt_f64_to_f16(uint64_t a, uint32_t fpcr, uint32_t* fpsr);
uint32_t fcvt_f64_to_f32(uint64_t a, uint32_t fpcr, uint32_t* fpsr);

// Integer <-> Float conversions (SCVTF / UCVTF / FCVTZS / FCVTZU)
uint16_t scvtf_i32_to_f16(int32_t v, uint32_t fpcr, uint32_t* fpsr);
uint16_t ucvtf_u32_to_f16(uint32_t v, uint32_t fpcr, uint32_t* fpsr);
uint16_t scvtf_i64_to_f16(int64_t v, uint32_t fpcr, uint32_t* fpsr);
uint16_t ucvtf_u64_to_f16(uint64_t v, uint32_t fpcr, uint32_t* fpsr);

uint32_t scvtf_i32_to_f32(int32_t v, uint32_t fpcr, uint32_t* fpsr);
uint32_t ucvtf_u32_to_f32(uint32_t v, uint32_t fpcr, uint32_t* fpsr);
uint32_t scvtf_i64_to_f32(int64_t v, uint32_t fpcr, uint32_t* fpsr);
uint32_t ucvtf_u64_to_f32(uint64_t v, uint32_t fpcr, uint32_t* fpsr);

uint64_t scvtf_i32_to_f64(int32_t v, uint32_t fpcr, uint32_t* fpsr);
uint64_t ucvtf_u32_to_f64(uint32_t v, uint32_t fpcr, uint32_t* fpsr);
uint64_t scvtf_i64_to_f64(int64_t v, uint32_t fpcr, uint32_t* fpsr);
uint64_t ucvtf_u64_to_f64(uint64_t v, uint32_t fpcr, uint32_t* fpsr);

int32_t  fcvtzs_f16_to_i32(uint16_t a, uint32_t fpcr, uint32_t* fpsr);
uint32_t fcvtzu_f16_to_u32(uint16_t a, uint32_t fpcr, uint32_t* fpsr);
int64_t  fcvtzs_f16_to_i64(uint16_t a, uint32_t fpcr, uint32_t* fpsr);
uint64_t fcvtzu_f16_to_u64(uint16_t a, uint32_t fpcr, uint32_t* fpsr);

int32_t  fcvtzs_f32_to_i32(uint32_t a, uint32_t fpcr, uint32_t* fpsr);
uint32_t fcvtzu_f32_to_u32(uint32_t a, uint32_t fpcr, uint32_t* fpsr);
int64_t  fcvtzs_f32_to_i64(uint32_t a, uint32_t fpcr, uint32_t* fpsr);
uint64_t fcvtzu_f32_to_u64(uint32_t a, uint32_t fpcr, uint32_t* fpsr);

int32_t  fcvtzs_f64_to_i32(uint64_t a, uint32_t fpcr, uint32_t* fpsr);
uint32_t fcvtzu_f64_to_u32(uint64_t a, uint32_t fpcr, uint32_t* fpsr);
int64_t  fcvtzs_f64_to_i64(uint64_t a, uint32_t fpcr, uint32_t* fpsr);
uint64_t fcvtzu_f64_to_u64(uint64_t a, uint32_t fpcr, uint32_t* fpsr);

}  // namespace hex::arm64_sf

#endif  // HEX_ANALYSIS_ARM64_SOFTFLOAT_HPP
