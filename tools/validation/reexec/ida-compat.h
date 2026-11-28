/*
 * hex-reexec IDA compatibility header v1.
 *
 * Minimal, documented re-implementation of the Hex-Rays pseudo-C type and
 * helper vocabulary (the names appear in published IDA Pro output), so the
 * published x86-64 IDA artifacts in the HumanEval-Decompile corpus can be
 * recompiled with GCC for the reference lane. It is written from the public
 * meaning of each name; it is not IDA's defs.h. Results of the IDA lane are
 * therefore "published IDA x86-64 artifact under hex compat header v1", never a
 * native IDA run.
 */
#ifndef HEX_REEXEC_IDA_COMPAT_H
#define HEX_REEXEC_IDA_COMPAT_H
#include <stdint.h>
#include <stddef.h>
#include <stdbool.h>
#include <string.h>
#include <ctype.h>
#include <immintrin.h>

typedef int8_t __int8;
typedef int16_t __int16;
typedef int32_t __int32;
typedef long long __int64;
typedef uint8_t _BYTE;
typedef uint16_t _WORD;
typedef uint32_t _DWORD;
typedef uint64_t _QWORD;
typedef unsigned __int128 _OWORD;
typedef int8_t _BOOL1;
typedef int16_t _BOOL2;
typedef int32_t _BOOL4;
typedef int64_t _BOOL8;
typedef uint8_t _UNKNOWN;

#define __fastcall
#define __cdecl
#define __stdcall
#define __usercall
#define __userpurge
#define __noreturn __attribute__((noreturn))
#define __spoils(...)
#define __hidden
#define __return_ptr
#define __struct_ptr
#define __shifted(t, d)
#define __high
#define __ptr32
#define __ptr64

#define LAST_IND(x, part_type) (sizeof(x) / sizeof(part_type) - 1)
#define LOW_IND(x, part_type) 0
#define HIGH_IND(x, part_type) LAST_IND(x, part_type)
#define BYTEn(x, n) (*((_BYTE *)&(x) + (n)))
#define WORDn(x, n) (*((_WORD *)&(x) + (n)))
#define DWORDn(x, n) (*((_DWORD *)&(x) + (n)))
#define LOBYTE(x) BYTEn(x, 0)
#define LOWORD(x) WORDn(x, 0)
#define LODWORD(x) DWORDn(x, 0)
#define HIBYTE(x) BYTEn(x, HIGH_IND(x, _BYTE))
#define HIWORD(x) WORDn(x, HIGH_IND(x, _WORD))
#define HIDWORD(x) DWORDn(x, HIGH_IND(x, _DWORD))
#define BYTE1(x) BYTEn(x, 1)
#define BYTE2(x) BYTEn(x, 2)
#define BYTE3(x) BYTEn(x, 3)
#define BYTE4(x) BYTEn(x, 4)
#define WORD1(x) WORDn(x, 1)
#define WORD2(x) WORDn(x, 2)
#define SLOBYTE(x) (*((int8_t *)&(x)))
#define SLOWORD(x) (*((int16_t *)&(x)))
#define SLODWORD(x) (*((int32_t *)&(x)))
#define SHIBYTE(x) (*((int8_t *)&(x) + HIGH_IND(x, _BYTE)))
#define SHIWORD(x) (*((int16_t *)&(x) + HIGH_IND(x, _WORD)))
#define SHIDWORD(x) (*((int32_t *)&(x) + HIGH_IND(x, _DWORD)))

#define __SPAIR64__(high, low) (((uint64_t)(uint32_t)(high) << 32) | (uint32_t)(low))
#define __PAIR64__(high, low) __SPAIR64__(high, low)

static inline float hex_ida_coerce_float(uint32_t v) { float f; memcpy(&f, &v, 4); return f; }
static inline double hex_ida_coerce_double(uint64_t v) { double d; memcpy(&d, &v, 8); return d; }
static inline uint32_t hex_ida_coerce_uint(float f) { uint32_t v; memcpy(&v, &f, 4); return v; }
static inline uint64_t hex_ida_coerce_uint64(double d) { uint64_t v; memcpy(&v, &d, 8); return v; }
#define COERCE_FLOAT(v) hex_ida_coerce_float((uint32_t)(v))
#define COERCE_DOUBLE(v) hex_ida_coerce_double((uint64_t)(v))
#define COERCE_UNSIGNED_INT(v) hex_ida_coerce_uint(v)
#define COERCE_UNSIGNED_INT64(v) hex_ida_coerce_uint64(v)

#define __ROL1__(x, n) ((uint8_t)(((uint8_t)(x) << ((n) & 7)) | ((uint8_t)(x) >> ((8 - ((n) & 7)) & 7))))
#define __ROR1__(x, n) __ROL1__(x, 8 - ((n) & 7))
#define __ROL4__(x, n) ((uint32_t)(((uint32_t)(x) << ((n) & 31)) | ((uint32_t)(x) >> ((32 - ((n) & 31)) & 31))))
#define __ROR4__(x, n) __ROL4__(x, 32 - ((n) & 31))
#define __ROL8__(x, n) ((uint64_t)(((uint64_t)(x) << ((n) & 63)) | ((uint64_t)(x) >> ((64 - ((n) & 63)) & 63))))
#define __ROR8__(x, n) __ROL8__(x, 64 - ((n) & 63))

/* Stack-protector reads: the canary value only has to be stable. */
static inline uint64_t __readfsqword(unsigned long off) { (void)off; return 0x2f2f2f2f2f2f2f2fULL; }

/* Not modelled: MSVC-style SSE member access such as `v.m128i_u64[0]`.
 * GCC vector types have no members, so artifacts that use it fail to compile;
 * the IDA lane reports them as `compatLimited` so the gap is visible. */

#endif
