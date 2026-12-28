#include <cassert>
#include <cstdint>
#include <cstdio>
#include <cstring>
#include <fstream>
#include <vector>

#include "../src/targets/arm64_decode.hpp"
#include "../include/arm64_insn_bits.hpp"

namespace {

struct OracleRow {
  uint32_t word;
  uint64_t pc;
  uint8_t kind;
  const char* kind_name;
  uint8_t rd;
  uint8_t rn;
  uint8_t rm;
  uint8_t has_target;
  uint64_t target;
  uint8_t has_pc_rel;
  uint8_t pc_rel_reg;
  uint8_t pc_rel_page;
  uint64_t pc_rel_val;
  uint8_t has_memory;
  uint8_t mem_load;
  uint8_t mem_store;
  uint8_t mem_size;
  uint8_t mem_base;
  uint8_t mem_has_disp;
  int64_t mem_disp;
  uint8_t has_cmp;
  int64_t cmp_imm;
};

static const OracleRow kRealElfOracle[86] = {
  {0x12800000U, 0x1000ULL, 3, "MOVIMM", 0, 0, 0, 0, 0x0ULL, 0, 0, 0, 0x0ULL, 0, 0, 0, 0, 0, 0, 0LL, 0, 0LL},
  {0x11000400U, 0x1004ULL, 5, "ARITH", 0, 0, 0, 0, 0x0ULL, 0, 0, 0, 0x0ULL, 0, 0, 0, 0, 0, 0, 0LL, 0, 0LL},
  {0xd65f03c0U, 0x1008ULL, 21, "RET", 0, 30, 31, 0, 0x0ULL, 0, 0, 0, 0x0ULL, 0, 0, 0, 0, 0, 0, 0LL, 0, 0LL},
  {0xf100001fU, 0x100cULL, 16, "CMP", 31, 0, 0, 0, 0x0ULL, 0, 0, 0, 0x0ULL, 0, 0, 0, 0, 0, 0, 0LL, 1, 0LL},
  {0x54000060U, 0x1010ULL, 17, "CONDBR", 0, 3, 0, 1, 0x101cULL, 0, 0, 0, 0x0ULL, 0, 0, 0, 0, 0, 0, 0LL, 0, 0LL},
  {0x91000400U, 0x1014ULL, 5, "ARITH", 0, 0, 0, 0, 0x0ULL, 0, 0, 0, 0x0ULL, 0, 0, 0, 0, 0, 0, 0LL, 0, 0LL},
  {0x14000002U, 0x1018ULL, 18, "BRANCH", 2, 0, 0, 1, 0x1020ULL, 0, 0, 0, 0x0ULL, 0, 0, 0, 0, 0, 0, 0LL, 0, 0LL},
  {0xd1000400U, 0x101cULL, 5, "ARITH", 0, 0, 0, 0, 0x0ULL, 0, 0, 0, 0x0ULL, 0, 0, 0, 0, 0, 0, 0LL, 0, 0LL},
  {0xd65f03c0U, 0x1020ULL, 21, "RET", 0, 30, 31, 0, 0x0ULL, 0, 0, 0, 0x0ULL, 0, 0, 0, 0, 0, 0, 0LL, 0, 0LL},
  {0xd10043ffU, 0x1024ULL, 5, "ARITH", 31, 31, 0, 0, 0x0ULL, 0, 0, 0, 0x0ULL, 0, 0, 0, 0, 0, 0, 0LL, 0, 0LL},
  {0xf90003e0U, 0x1028ULL, 15, "STORE", 0, 31, 0, 0, 0x0ULL, 0, 0, 0, 0x0ULL, 1, 0, 1, 8, 31, 1, 0LL, 0, 0LL},
  {0xf94003e1U, 0x102cULL, 14, "LOAD", 1, 31, 0, 0, 0x0ULL, 0, 0, 0, 0x0ULL, 1, 1, 0, 8, 31, 1, 0LL, 0, 0LL},
  {0x91000820U, 0x1030ULL, 5, "ARITH", 0, 1, 0, 0, 0x0ULL, 0, 0, 0, 0x0ULL, 0, 0, 0, 0, 0, 0, 0LL, 0, 0LL},
  {0x910043ffU, 0x1034ULL, 5, "ARITH", 31, 31, 0, 0, 0x0ULL, 0, 0, 0, 0x0ULL, 0, 0, 0, 0, 0, 0, 0LL, 0, 0LL},
  {0xd65f03c0U, 0x1038ULL, 21, "RET", 0, 30, 31, 0, 0x0ULL, 0, 0, 0, 0x0ULL, 0, 0, 0, 0, 0, 0, 0LL, 0, 0LL},
  {0xa9bf7bfdU, 0x103cULL, 15, "STORE", 29, 31, 31, 0, 0x0ULL, 0, 0, 0, 0x0ULL, 1, 0, 1, 16, 31, 1, -16LL, 0, 0LL},
  {0x910003fdU, 0x1040ULL, 4, "MOVREG", 29, 31, 0, 0, 0x0ULL, 0, 0, 0, 0x0ULL, 0, 0, 0, 0, 0, 0, 0LL, 0, 0LL},
  {0xaa0103e0U, 0x1044ULL, 4, "MOVREG", 0, 31, 1, 0, 0x0ULL, 0, 0, 0, 0x0ULL, 0, 0, 0, 0, 0, 0, 0LL, 0, 0LL},
  {0xaa0203e1U, 0x1048ULL, 4, "MOVREG", 1, 31, 2, 0, 0x0ULL, 0, 0, 0, 0x0ULL, 0, 0, 0, 0, 0, 0, 0LL, 0, 0LL},
  {0x94000004U, 0x104cULL, 19, "CALL", 4, 0, 0, 1, 0x105cULL, 0, 0, 0, 0x0ULL, 0, 0, 0, 0, 0, 0, 0LL, 0, 0LL},
  {0x91000400U, 0x1050ULL, 5, "ARITH", 0, 0, 0, 0, 0x0ULL, 0, 0, 0, 0x0ULL, 0, 0, 0, 0, 0, 0, 0LL, 0, 0LL},
  {0xa8c17bfdU, 0x1054ULL, 14, "LOAD", 29, 31, 1, 0, 0x0ULL, 0, 0, 0, 0x0ULL, 1, 1, 0, 16, 31, 1, 16LL, 0, 0LL},
  {0xd65f03c0U, 0x1058ULL, 21, "RET", 0, 30, 31, 0, 0x0ULL, 0, 0, 0, 0x0ULL, 0, 0, 0, 0, 0, 0, 0LL, 0, 0LL},
  {0x8b010000U, 0x105cULL, 5, "ARITH", 0, 0, 1, 0, 0x0ULL, 0, 0, 0, 0x0ULL, 0, 0, 0, 0, 0, 0, 0LL, 0, 0LL},
  {0xd65f03c0U, 0x1060ULL, 21, "RET", 0, 30, 31, 0, 0x0ULL, 0, 0, 0, 0x0ULL, 0, 0, 0, 0, 0, 0, 0LL, 0, 0LL},
  {0xc87f8440U, 0x1064ULL, 23, "ATOMIC", 0, 2, 31, 0, 0x0ULL, 0, 0, 0, 0x0ULL, 1, 1, 0, 16, 2, 1, 0LL, 0, 0LL},
  {0xd65f03c0U, 0x1068ULL, 21, "RET", 0, 30, 31, 0, 0x0ULL, 0, 0, 0, 0x0ULL, 0, 0, 0, 0, 0, 0, 0LL, 0, 0LL},
  {0x1e622820U, 0x1000ULL, 10, "FARITH", 0, 1, 2, 0, 0x0ULL, 0, 0, 0, 0x0ULL, 0, 0, 0, 0, 0, 0, 0LL, 0, 0LL},
  {0xd65f03c0U, 0x1004ULL, 21, "RET", 0, 30, 31, 0, 0x0ULL, 0, 0, 0, 0x0ULL, 0, 0, 0, 0, 0, 0, 0LL, 0, 0LL},
  {0x1e612000U, 0x1008ULL, 16, "CMP", 0, 0, 1, 0, 0x0ULL, 0, 0, 0, 0x0ULL, 0, 0, 0, 0, 0, 0, 0LL, 0, 0LL},
  {0x54000060U, 0x100cULL, 17, "CONDBR", 0, 3, 0, 1, 0x1018ULL, 0, 0, 0, 0x0ULL, 0, 0, 0, 0, 0, 0, 0LL, 0, 0LL},
  {0x1e623820U, 0x1010ULL, 10, "FARITH", 0, 1, 2, 0, 0x0ULL, 0, 0, 0, 0x0ULL, 0, 0, 0, 0, 0, 0, 0LL, 0, 0LL},
  {0xd65f03c0U, 0x1014ULL, 21, "RET", 0, 30, 31, 0, 0x0ULL, 0, 0, 0, 0x0ULL, 0, 0, 0, 0, 0, 0, 0LL, 0, 0LL},
  {0x1e620820U, 0x1018ULL, 11, "FMUL", 0, 1, 2, 0, 0x0ULL, 0, 0, 0, 0x0ULL, 0, 0, 0, 0, 0, 0, 0LL, 0, 0LL},
  {0xd65f03c0U, 0x101cULL, 21, "RET", 0, 30, 31, 0, 0x0ULL, 0, 0, 0, 0x0ULL, 0, 0, 0, 0, 0, 0, 0LL, 0, 0LL},
  {0x4ea28420U, 0x1020ULL, 13, "SIMD", 0, 1, 2, 0, 0x0ULL, 0, 0, 0, 0x0ULL, 0, 0, 0, 0, 0, 0, 0LL, 0, 0LL},
  {0xd65f03c0U, 0x1024ULL, 21, "RET", 0, 30, 31, 0, 0x0ULL, 0, 0, 0, 0x0ULL, 0, 0, 0, 0, 0, 0, 0LL, 0, 0LL},
  {0xc8dffc20U, 0x1028ULL, 23, "ATOMIC", 0, 1, 31, 0, 0x0ULL, 0, 0, 0, 0x0ULL, 1, 1, 0, 8, 1, 1, 0LL, 0, 0LL},
  {0xd65f03c0U, 0x102cULL, 21, "RET", 0, 30, 31, 0, 0x0ULL, 0, 0, 0, 0x0ULL, 0, 0, 0, 0, 0, 0, 0LL, 0, 0LL},
  {0xc89ffc20U, 0x1030ULL, 23, "ATOMIC", 0, 1, 31, 0, 0x0ULL, 0, 0, 0, 0x0ULL, 1, 0, 1, 8, 1, 1, 0LL, 0, 0LL},
  {0xd65f03c0U, 0x1034ULL, 21, "RET", 0, 30, 31, 0, 0x0ULL, 0, 0, 0, 0x0ULL, 0, 0, 0, 0, 0, 0, 0LL, 0, 0LL},
  {0xc85f7c20U, 0x1038ULL, 23, "ATOMIC", 0, 1, 31, 0, 0x0ULL, 0, 0, 0, 0x0ULL, 1, 1, 0, 8, 1, 1, 0LL, 0, 0LL},
  {0xc8027c20U, 0x103cULL, 23, "ATOMIC", 0, 1, 2, 0, 0x0ULL, 0, 0, 0, 0x0ULL, 1, 0, 1, 8, 1, 1, 0LL, 0, 0LL},
  {0xd65f03c0U, 0x1040ULL, 21, "RET", 0, 30, 31, 0, 0x0ULL, 0, 0, 0, 0x0ULL, 0, 0, 0, 0, 0, 0, 0LL, 0, 0LL},
  {0xd283fe09U, 0x1000ULL, 3, "MOVIMM", 9, 16, 3, 0, 0x0ULL, 0, 0, 0, 0x0ULL, 0, 0, 0, 0, 0, 0, 0LL, 0, 0LL},
  {0x91004129U, 0x1004ULL, 5, "ARITH", 9, 9, 0, 0, 0x0ULL, 0, 0, 0, 0x0ULL, 0, 0, 0, 0, 0, 0, 0LL, 0, 0LL},
  {0xf90003e9U, 0x1008ULL, 15, "STORE", 9, 31, 0, 0, 0x0ULL, 0, 0, 0, 0x0ULL, 1, 0, 1, 8, 31, 1, 0LL, 0, 0LL},
  {0xd65f03c0U, 0x100cULL, 21, "RET", 0, 30, 31, 0, 0x0ULL, 0, 0, 0, 0x0ULL, 0, 0, 0, 0, 0, 0, 0LL, 0, 0LL},
  {0x91000400U, 0x1010ULL, 5, "ARITH", 0, 0, 0, 0, 0x0ULL, 0, 0, 0, 0x0ULL, 0, 0, 0, 0, 0, 0, 0LL, 0, 0LL},
  {0xd65f03c0U, 0x1014ULL, 21, "RET", 0, 30, 31, 0, 0x0ULL, 0, 0, 0, 0x0ULL, 0, 0, 0, 0, 0, 0, 0LL, 0, 0LL},
  {0xa9bf7bfdU, 0x1000ULL, 15, "STORE", 29, 31, 31, 0, 0x0ULL, 0, 0, 0, 0x0ULL, 1, 0, 1, 16, 31, 1, -16LL, 0, 0LL},
  {0xd2821009U, 0x1004ULL, 3, "MOVIMM", 9, 0, 2, 0, 0x0ULL, 0, 0, 0, 0x0ULL, 0, 0, 0, 0, 0, 0, 0LL, 0, 0LL},
  {0x9240000aU, 0x1008ULL, 8, "LOGIC", 10, 0, 0, 0, 0x0ULL, 0, 0, 0, 0x0ULL, 0, 0, 0, 0, 0, 0, 0LL, 0, 0LL},
  {0xd37df14aU, 0x100cULL, 9, "SHIFT", 10, 10, 29, 0, 0x0ULL, 0, 0, 0, 0x0ULL, 0, 0, 0, 0, 0, 0, 0LL, 0, 0LL},
  {0x8b0a0129U, 0x1010ULL, 5, "ARITH", 9, 9, 10, 0, 0x0ULL, 0, 0, 0, 0x0ULL, 0, 0, 0, 0, 0, 0, 0LL, 0, 0LL},
  {0xf940012bU, 0x1014ULL, 14, "LOAD", 11, 9, 0, 0, 0x0ULL, 0, 0, 0, 0x0ULL, 1, 1, 0, 8, 9, 1, 0LL, 0, 0LL},
  {0xd63f0160U, 0x1018ULL, 20, "INDCALL", 0, 11, 31, 0, 0x0ULL, 0, 0, 0, 0x0ULL, 0, 0, 0, 0, 0, 0, 0LL, 0, 0LL},
  {0xa8c17bfdU, 0x101cULL, 14, "LOAD", 29, 31, 1, 0, 0x0ULL, 0, 0, 0, 0x0ULL, 1, 1, 0, 16, 31, 1, 16LL, 0, 0LL},
  {0xd65f03c0U, 0x1020ULL, 21, "RET", 0, 30, 31, 0, 0x0ULL, 0, 0, 0, 0x0ULL, 0, 0, 0, 0, 0, 0, 0LL, 0, 0LL},
  {0xd503201fU, 0x1024ULL, 1, "NOP", 31, 0, 3, 0, 0x0ULL, 0, 0, 0, 0x0ULL, 0, 0, 0, 0, 0, 0, 0LL, 0, 0LL},
  {0xd503201fU, 0x1028ULL, 1, "NOP", 31, 0, 3, 0, 0x0ULL, 0, 0, 0, 0x0ULL, 0, 0, 0, 0, 0, 0, 0LL, 0, 0LL},
  {0xd503201fU, 0x102cULL, 1, "NOP", 31, 0, 3, 0, 0x0ULL, 0, 0, 0, 0x0ULL, 0, 0, 0, 0, 0, 0, 0LL, 0, 0LL},
  {0x91000400U, 0x1030ULL, 5, "ARITH", 0, 0, 0, 0, 0x0ULL, 0, 0, 0, 0x0ULL, 0, 0, 0, 0, 0, 0, 0LL, 0, 0LL},
  {0xd65f03c0U, 0x1034ULL, 21, "RET", 0, 30, 31, 0, 0x0ULL, 0, 0, 0, 0x0ULL, 0, 0, 0, 0, 0, 0, 0LL, 0, 0LL},
  {0xd1000400U, 0x1038ULL, 5, "ARITH", 0, 0, 0, 0, 0x0ULL, 0, 0, 0, 0x0ULL, 0, 0, 0, 0, 0, 0, 0LL, 0, 0LL},
  {0xd65f03c0U, 0x103cULL, 21, "RET", 0, 30, 31, 0, 0x0ULL, 0, 0, 0, 0x0ULL, 0, 0, 0, 0, 0, 0, 0LL, 0, 0LL},
  {0x0U, 0x1040ULL, 25, "TRAP", 0, 0, 0, 0, 0x0ULL, 0, 0, 0, 0x0ULL, 0, 0, 0, 0, 0, 0, 0LL, 0, 0LL},
  {0x0U, 0x1044ULL, 25, "TRAP", 0, 0, 0, 0, 0x0ULL, 0, 0, 0, 0x0ULL, 0, 0, 0, 0, 0, 0, 0LL, 0, 0LL},
  {0x0U, 0x1048ULL, 25, "TRAP", 0, 0, 0, 0, 0x0ULL, 0, 0, 0, 0x0ULL, 0, 0, 0, 0, 0, 0, 0LL, 0, 0LL},
  {0x0U, 0x104cULL, 25, "TRAP", 0, 0, 0, 0, 0x0ULL, 0, 0, 0, 0x0ULL, 0, 0, 0, 0, 0, 0, 0LL, 0, 0LL},
  {0x0U, 0x1050ULL, 25, "TRAP", 0, 0, 0, 0, 0x0ULL, 0, 0, 0, 0x0ULL, 0, 0, 0, 0, 0, 0, 0LL, 0, 0LL},
  {0x0U, 0x1054ULL, 25, "TRAP", 0, 0, 0, 0, 0x0ULL, 0, 0, 0, 0x0ULL, 0, 0, 0, 0, 0, 0, 0LL, 0, 0LL},
  {0x0U, 0x1058ULL, 25, "TRAP", 0, 0, 0, 0, 0x0ULL, 0, 0, 0, 0x0ULL, 0, 0, 0, 0, 0, 0, 0LL, 0, 0LL},
  {0x0U, 0x105cULL, 25, "TRAP", 0, 0, 0, 0, 0x0ULL, 0, 0, 0, 0x0ULL, 0, 0, 0, 0, 0, 0, 0LL, 0, 0LL},
  {0x0U, 0x1060ULL, 25, "TRAP", 0, 0, 0, 0, 0x0ULL, 0, 0, 0, 0x0ULL, 0, 0, 0, 0, 0, 0, 0LL, 0, 0LL},
  {0x0U, 0x1064ULL, 25, "TRAP", 0, 0, 0, 0, 0x0ULL, 0, 0, 0, 0x0ULL, 0, 0, 0, 0, 0, 0, 0LL, 0, 0LL},
  {0x0U, 0x1068ULL, 25, "TRAP", 0, 0, 0, 0, 0x0ULL, 0, 0, 0, 0x0ULL, 0, 0, 0, 0, 0, 0, 0LL, 0, 0LL},
  {0x0U, 0x106cULL, 25, "TRAP", 0, 0, 0, 0, 0x0ULL, 0, 0, 0, 0x0ULL, 0, 0, 0, 0, 0, 0, 0LL, 0, 0LL},
  {0x0U, 0x1070ULL, 25, "TRAP", 0, 0, 0, 0, 0x0ULL, 0, 0, 0, 0x0ULL, 0, 0, 0, 0, 0, 0, 0LL, 0, 0LL},
  {0x0U, 0x1074ULL, 25, "TRAP", 0, 0, 0, 0, 0x0ULL, 0, 0, 0, 0x0ULL, 0, 0, 0, 0, 0, 0, 0LL, 0, 0LL},
  {0x0U, 0x1078ULL, 25, "TRAP", 0, 0, 0, 0, 0x0ULL, 0, 0, 0, 0x0ULL, 0, 0, 0, 0, 0, 0, 0LL, 0, 0LL},
  {0x0U, 0x107cULL, 25, "TRAP", 0, 0, 0, 0, 0x0ULL, 0, 0, 0, 0x0ULL, 0, 0, 0, 0, 0, 0, 0LL, 0, 0LL},
  {0x1030U, 0x1080ULL, 25, "TRAP", 16, 1, 0, 0, 0x0ULL, 0, 0, 0, 0x0ULL, 0, 0, 0, 0, 0, 0, 0LL, 0, 0LL},
  {0x0U, 0x1084ULL, 25, "TRAP", 0, 0, 0, 0, 0x0ULL, 0, 0, 0, 0x0ULL, 0, 0, 0, 0, 0, 0, 0LL, 0, 0LL},
  {0x1038U, 0x1088ULL, 25, "TRAP", 24, 1, 0, 0, 0x0ULL, 0, 0, 0, 0x0ULL, 0, 0, 0, 0, 0, 0, 0LL, 0, 0LL},
  {0x0U, 0x108cULL, 25, "TRAP", 0, 0, 0, 0, 0x0ULL, 0, 0, 0, 0x0ULL, 0, 0, 0, 0, 0, 0, 0LL, 0, 0LL},
};

static std::vector<uint32_t> read_elf_words(const char* path, size_t offset, size_t byte_len) {
  std::ifstream ifs(path, std::ios::binary);
  assert(ifs.good() && "failed to open ARM64 ELF fixture");
  ifs.seekg(static_cast<std::streamoff>(offset), std::ios::beg);
  std::vector<uint8_t> raw(byte_len);
  ifs.read(reinterpret_cast<char*>(raw.data()), static_cast<std::streamsize>(byte_len));
  assert(static_cast<size_t>(ifs.gcount()) == byte_len);
  std::vector<uint32_t> out(byte_len / 4u);
  for (size_t i = 0; i < out.size(); ++i) {
    out[i] = static_cast<uint32_t>(raw[i * 4u]) |
             (static_cast<uint32_t>(raw[i * 4u + 1u]) << 8) |
             (static_cast<uint32_t>(raw[i * 4u + 2u]) << 16) |
             (static_cast<uint32_t>(raw[i * 4u + 3u]) << 24);
  }
  return out;
}

static void test_real_elf_binaries_oracle_parity() {
  struct BinSpec { const char* path; size_t off; size_t len; uint64_t base; };
  static constexpr BinSpec kBins[4] = {
      {"tests/scpa/fixtures/arm64-real-byte-semantic-holdout.elf", 0x1000u, 108u, 0x1000ULL},
      {"tests/scpa/fixtures/arm64-real-byte-fpsimd-atomic-holdout.elf", 0x1000u, 68u, 0x1000ULL},
      {"tests/scpa/fixtures/threaded-integer.elf", 0x1000u, 24u, 0x1000ULL},
      {"tests/scpa/fixtures/dispatch-table.elf", 0x1000u, 144u, 0x1000ULL},
  };

  size_t oracle_idx = 0u;
  for (const auto& bin : kBins) {
    const auto words = read_elf_words(bin.path, bin.off, bin.len);
    std::vector<HexArm64Decoded> decoded(words.size());
    std::vector<uint8_t> kinds(words.size());
    assert(hex_arm64_decode_batch(words.data(), static_cast<uint32_t>(words.size()),
                                  bin.base, decoded.data()) == HEX_OK);
    assert(hex_arm64_classify_batch(words.data(), static_cast<uint32_t>(words.size()),
                                    kinds.data()) == HEX_OK);

    for (size_t i = 0; i < words.size(); ++i, ++oracle_idx) {
      const OracleRow& exp = kRealElfOracle[oracle_idx];
      const HexArm64Decoded& d = decoded[i];
      assert(d.word == exp.word);
      assert(d.pc == exp.pc);
      assert(d.kind == exp.kind);
      assert(kinds[i] == exp.kind);
      assert(hex_arm64_classify_word(exp.word) == exp.kind);
      assert(std::strcmp(hex_arm64_kind_name(d.kind), exp.kind_name) == 0);
      assert(d.rd == exp.rd);
      assert(d.rn == exp.rn);
      assert(d.rm == exp.rm);
      assert(d.has_target == exp.has_target);
      if (exp.has_target) assert(d.target == exp.target);
      assert(d.has_pc_rel == exp.has_pc_rel);
      if (exp.has_pc_rel) {
        assert(d.pc_rel.valid == 1u);
        assert(d.pc_rel.reg == exp.pc_rel_reg);
        assert(d.pc_rel.page == exp.pc_rel_page);
        assert(d.pc_rel.value == exp.pc_rel_val);
      }
      assert(d.has_memory == exp.has_memory);
      if (exp.has_memory) {
        assert(d.memory.valid == 1u);
        assert(d.memory.load == exp.mem_load);
        assert(d.memory.store == exp.mem_store);
        assert(d.memory.size == exp.mem_size);
        assert(d.memory.base == exp.mem_base);
        assert(d.memory.has_disp == exp.mem_has_disp);
        if (exp.mem_has_disp) assert(d.memory.disp == exp.mem_disp);
      }
      assert(d.has_compare_with == exp.has_cmp);
      if (exp.has_cmp) assert(d.compare_with == exp.cmp_imm);
      if (d.kind != HEX_ARM64_KIND_TRAP) {
        assert(std::strcmp(d.mn, "udf") != 0);
      }
    }
  }
  assert(oracle_idx == 86u);
}

static void test_capability_table_and_decompiler_gate() {
  // Capability table checks
  assert(hex_arm64_kind_capability(HEX_ARM64_KIND_MOVIMM) == HEX_ARM64_CAP_DECOMP);
  assert(hex_arm64_kind_capability(HEX_ARM64_KIND_MOVREG) == HEX_ARM64_CAP_DECOMP);
  assert(hex_arm64_kind_capability(HEX_ARM64_KIND_ARITH) == HEX_ARM64_CAP_DECOMP);
  assert(hex_arm64_kind_capability(HEX_ARM64_KIND_MUL) == HEX_ARM64_CAP_DECOMP);
  assert(hex_arm64_kind_capability(HEX_ARM64_KIND_RET) == HEX_ARM64_CAP_DECOMP);
  assert(hex_arm64_kind_capability(HEX_ARM64_KIND_LOAD) == HEX_ARM64_CAP_FALLBACK);
  assert(hex_arm64_kind_capability(HEX_ARM64_KIND_ATOMIC) == HEX_ARM64_CAP_FALLBACK);
  assert(hex_arm64_kind_capability(HEX_ARM64_KIND_SIMD) == HEX_ARM64_CAP_FALLBACK);
  assert(hex_arm64_kind_capability(255u) == HEX_ARM64_CAP_FALLBACK);

  // Expanded capability table checks (Wave 7)
  assert(hex_arm64_kind_capability(HEX_ARM64_KIND_NOP) == HEX_ARM64_CAP_DECOMP);
  assert(hex_arm64_kind_capability(HEX_ARM64_KIND_LOGIC) == HEX_ARM64_CAP_DECOMP);
  assert(hex_arm64_kind_capability(HEX_ARM64_KIND_SHIFT) == HEX_ARM64_CAP_DECOMP);
  assert(hex_arm64_kind_capability(HEX_ARM64_KIND_CMP) == HEX_ARM64_CAP_DECOMP);
  assert(hex_arm64_kind_capability(HEX_ARM64_KIND_CONDBR) == HEX_ARM64_CAP_DECOMP);
  assert(hex_arm64_kind_capability(HEX_ARM64_KIND_BRANCH) == HEX_ARM64_CAP_DECOMP);

  // Supported exact-parity instructions -> 1
  assert(hex_arm64_is_decompiler_supported(0xd65f03c0U) == 1);  // ret
  assert(hex_arm64_is_decompiler_supported(0xd503201fU) == 1);  // nop
  assert(hex_arm64_is_decompiler_supported(0x0b010000U) == 1);  // add w0, w0, w1
  assert(hex_arm64_is_decompiler_supported(0xcb010000U) == 1);  // sub x0, x0, x1
  assert(hex_arm64_is_decompiler_supported(0x91004000U) == 1);  // add x0, x0, #0x10 (imm, sh=0)
  assert(hex_arm64_is_decompiler_supported(0x91400400U) == 1);  // add x0, x0, #1, lsl #12 (sh=1)
  assert(hex_arm64_is_decompiler_supported(0xd1000400U) == 1);  // sub x0, x0, #1
  assert(hex_arm64_is_decompiler_supported(0xd10043ffU) == 1);  // sub sp, sp, #0x10 (prologue)
  assert(hex_arm64_is_decompiler_supported(0x910043ffU) == 1);  // add sp, sp, #0x10 (epilogue)
  assert(hex_arm64_is_decompiler_supported(0x1b017c00U) == 1);  // mul w0, w0, w1
  assert(hex_arm64_is_decompiler_supported(0xaa0103e0U) == 1);  // mov x0, x1 (orr x0, xzr, x1)
  assert(hex_arm64_is_decompiler_supported(0x52800020U) == 1);  // movz w0, #1
  assert(hex_arm64_is_decompiler_supported(0x8a010000U) == 1);  // and x0, x0, x1 (shift=0)
  assert(hex_arm64_is_decompiler_supported(0xca010000U) == 1);  // eor x0, x0, x1 (shift=0)
  assert(hex_arm64_is_decompiler_supported(0x9ac12000U) == 1);  // lslv x0, x0, x1
  assert(hex_arm64_is_decompiler_supported(0x9ac12400U) == 1);  // lsrv x0, x0, x1
  assert(hex_arm64_is_decompiler_supported(0x9ac12800U) == 1);  // asrv x0, x0, x1
  assert(hex_arm64_is_decompiler_supported(0xf100001fU) == 1);  // cmp x0, #0 (imm)
  assert(hex_arm64_is_decompiler_supported(0xeb01001fU) == 1);  // cmp x0, x1 (shifted reg, sh=0)
  assert(hex_arm64_is_decompiler_supported(0x14000002U) == 1);  // b +8
  assert(hex_arm64_is_decompiler_supported(0x54000060U) == 1);  // b.eq +12
  assert(hex_arm64_is_decompiler_supported(0xb4000040U) == 1);  // cbz x0, +8
  assert(hex_arm64_is_decompiler_supported(0xb5000040U) == 1);  // cbnz x0, +8
  assert(hex_arm64_is_decompiler_supported(0xa9bf7bfdU) == 1);  // stp x29, x30, [sp, #-16]!
  assert(hex_arm64_is_decompiler_supported(0xa8c17bfdU) == 1);  // ldp x29, x30, [sp], #16

  // Strict fail-closed rejections -> 0 (must fall back)
  assert(hex_arm64_is_decompiler_supported(0xaa010000U) == 0);  // ORR x0, x0, x1 (non-alias)
  assert(hex_arm64_is_decompiler_supported(0xb2401fe0U) == 0);  // ORR imm (mov x0, #0xff)
  assert(hex_arm64_is_decompiler_supported(0x1e6e1000U) == 0);  // FMOV d0, #1.0
  assert(hex_arm64_is_decompiler_supported(0x92800000U) == 0);  // MOVN x0, #0
  assert(hex_arm64_is_decompiler_supported(0x12800000U) == 0);  // MOVN w0, #0
  assert(hex_arm64_is_decompiler_supported(0xf2800020U) == 0);  // MOVK x0, #1
  assert(hex_arm64_is_decompiler_supported(0x1b01fc00U) == 0);  // MNEG/MSUB w0, w0, w1
  assert(hex_arm64_is_decompiler_supported(0x9b217c00U) == 0);  // SMULL x0, w0, w1
  assert(hex_arm64_is_decompiler_supported(0x1b010800U) == 0);  // MADD w0, w0, w1, w2 (ra != 31)
  assert(hex_arm64_is_decompiler_supported(0x910003e0U) == 0);  // MOV x0, sp (group 8)
  assert(hex_arm64_is_decompiler_supported(0xb1004000U) == 0);  // ADDS x0, x0, #0x10 (flag-setting)
  assert(hex_arm64_is_decompiler_supported(0x0b010400U) == 0);  // ADD w0, w0, w1, lsl #1 (imm6!=0)
  assert(hex_arm64_is_decompiler_supported(0x8a010400U) == 0);  // AND x0, x0, x1, lsl #1 (imm6!=0)
  assert(hex_arm64_is_decompiler_supported(0x9ac12c00U) == 0);  // RORV x0, x0, x1
  assert(hex_arm64_is_decompiler_supported(0xd65f0100U) == 0);  // RET x8 (rn != 30)
  assert(hex_arm64_is_decompiler_supported(0xd65f0bffU) == 0);  // RETAA (PAC)
  assert(hex_arm64_is_decompiler_supported(0xd61f0100U) == 0);  // BR x8 (indirect branch)
  assert(hex_arm64_is_decompiler_supported(0x36000040U) == 0);  // TBZ w0, #0, +8
  assert(hex_arm64_is_decompiler_supported(0xc87f8440U) == 0);  // LDAXP (atomic)
  assert(hex_arm64_is_decompiler_supported(0xc8228440U) == 0);  // STLXP (atomic)
  assert(hex_arm64_is_decompiler_supported(0xc8dffc20U) == 0);  // LDAR (atomic)
  assert(hex_arm64_is_decompiler_supported(0xc89ffc20U) == 0);  // STLR (atomic)
  assert(hex_arm64_is_decompiler_supported(0xc85f7c20U) == 0);  // LDXR (atomic)
  assert(hex_arm64_is_decompiler_supported(0x1e622820U) == 0);  // FADD d0, d1, d2 (FP)
  assert(hex_arm64_is_decompiler_supported(0x1e620820U) == 0);  // FMUL d0, d1, d2 (FP)
  assert(hex_arm64_is_decompiler_supported(0x1e612000U) == 0);  // FCMP d0, d1 (FP CMP)
  assert(hex_arm64_is_decompiler_supported(0x4ea28420U) == 0);  // SIMD
  assert(hex_arm64_is_decompiler_supported(0xa9bf07e0U) == 0);  // STP x0, x1, [sp, #-16]! (non-x29/x30)
  assert(hex_arm64_is_decompiler_supported(0xf94003e1U) == 0);  // LDR x1, [sp] (general load)
}

static void test_issue_regressions_and_formatting() {
  // #3936: pairedOffset ADD (immediate) LSL #12
  {
    HexArm64PairedOffset po{};
    assert(hex_arm64_paired_offset(0x91400400U, &po) == 1);
    assert(po.rn == 0 && po.rd == 0 && po.imm == 0x1000ULL && po.load == 0);
    assert(hex_arm64_paired_offset(0x91000400U, &po) == 1);
    assert(po.imm == 1ULL);
  }
  // #3975: FEAT_MTE STGP pair scale
  {
    HexArm64MemAccess m{};
    assert(hex_arm64_memory_access(0x69008440U, &m) == 1);
    assert(m.store == 1 && m.pair == 1 && m.element_size == 8 && m.size == 16 && m.disp == 16 && m.tag == 1);
    assert(hex_arm64_memory_access(0x693f8440U, &m) == 1);
    assert(m.disp == -16 && m.tag == 1);
  }
  // #4032: PC-relative uint64 wraparound
  {
    uint64_t tgt = 0;
    assert(hex_arm64_branch_imm26(0x17ffffffU, 0ULL, &tgt) == 1 && tgt == 0xfffffffffffffffcULL);
    assert(hex_arm64_literal_target(0x58ffffe0U, 0ULL, &tgt) == 1 && tgt == 0xfffffffffffffffcULL);
    HexArm64PcRel pr{};
    assert(hex_arm64_pc_rel_target(0x70ffffe0U, 0ULL, &pr) == 1 && pr.page == 0 && pr.value == 0xffffffffffffffffULL);
    assert(hex_arm64_pc_rel_target(0xf0ffffe0U, 0ULL, &pr) == 1 && pr.page == 1 && pr.value == 0xfffffffffffff000ULL);
  }
  // #4180: PAC branches & returns
  {
    assert(hex_arm64_classify_word(0xd71f0801U) == HEX_ARM64_KIND_BRANCH);
    assert(hex_arm64_classify_word(0xd65f0bffU) == HEX_ARM64_KIND_RET);
    assert(hex_arm64_classify_word(0xd73f0801U) == HEX_ARM64_KIND_INDCALL);
  }
  // #9629: Fixed-point FP conversions
  {
    assert(hex_arm64_classify_word(0x1e02fc00U) == HEX_ARM64_KIND_FCONV);
    assert(hex_arm64_classify_word(0x9e42c020U) == HEX_ARM64_KIND_FCONV);
  }
  // NEON structure examples independently decoded by the Capstone test oracle.
  const struct { uint32_t word; const char* mn; const char* ops; } neon[] = {
    {0x4d40c020u, "ld1r", "{v0.16b}, [x1]"},
    {0x0dffc482u, "ld2r", "{v2.4h, v3.4h}, [x4], #0x4"},
    // LLVM MC Disassembler/AArch64/neon-instructions.txt: arrangement counts
    // survive both immediate post-index and wrapped register lists.
    {0x0ddfe000u, "ld3r", "{v0.8b, v1.8b, v2.8b}, [x0], #0x3"},
    {0x0dfeebffu, "ld4r", "{v31.2s, v0.2s, v1.2s, v2.2s}, [sp], x30"},
    {0x4d401ca4u, "ld1", "{v4.b}[15], [x5]"},
    {0x4cc64bffu, "ld3", "{v31.4s, v0.4s, v1.4s}, [sp], x6"},
  };
  for (const auto& ex : neon) {
    HexArm64Decoded d{};
    assert(hex_arm64_decode_word(ex.word, 0x1000u, &d) == HEX_OK);
    assert(d.has_memory && d.memory.vector);
    assert(std::strcmp(d.mn, ex.mn) == 0 && std::strcmp(d.ops, ex.ops) == 0);
  }
  // Formatting: post-index disp==0 keeps ", #0x0"; unformatted valid insn is "" not "udf"
  {
    HexArm64Decoded d{};
    assert(hex_arm64_decode_word(0xf8400420U, 0x1000ULL, &d) == HEX_OK);
    assert(std::strcmp(d.mn, "ldr") == 0 && std::strcmp(d.ops, "x0, [x1], #0x0") == 0);
    assert(hex_arm64_decode_word(0x9ac10c00U, 0x1000ULL, &d) == HEX_OK);
    assert(d.kind == HEX_ARM64_KIND_DIV && std::strcmp(d.mn, "") == 0);
    assert(hex_arm64_decode_word(0x00000001U, 0x1000ULL, &d) == HEX_OK);
    assert(d.kind == HEX_ARM64_KIND_TRAP && std::strcmp(d.mn, "udf") == 0 && std::strcmp(d.ops, "#0x1") == 0);
  }
}

static void test_arm64e_pac_recognition_and_gate() {
  // Positive: all required arm64e PAC instructions must return 1 for hex_arm64_is_pac_word
  // and 0 (fail-closed) for hex_arm64_is_decompiler_supported.
  const uint32_t kPacWords[] = {
      // Data-processing 1-source (Z=0)
      0xdac10020U,  // pacia x0, x1
      0xdac10420U,  // pacib x0, x1
      0xdac10820U,  // pacda x0, x1
      0xdac10c20U,  // pacdb x0, x1
      0xdac11020U,  // autia x0, x1
      0xdac11420U,  // autib x0, x1
      0xdac11820U,  // autda x0, x1
      0xdac11c20U,  // autdb x0, x1
      // Data-processing 1-source (Z=1)
      0xdac123e0U,  // paciza x0
      0xdac127e0U,  // pacizb x0
      0xdac12be0U,  // pacdza x0
      0xdac12fe0U,  // pacdzb x0
      0xdac133e0U,  // autiza x0
      0xdac137e0U,  // autizb x0
      0xdac13be0U,  // autdza x0
      0xdac13fe0U,  // autdzb x0
      // Strip PAC
      0xdac143e0U,  // xpaci x0
      0xdac147e0U,  // xpacd x0
      0xd50320ffU,  // xpaclri
      // Generic PAC
      0x9ac23020U,  // pacga x0, x1, x2
      // HINT-space PAC/AUT
      0xd503231fU,  // paciaz
      0xd503233fU,  // paciasp
      0xd503235fU,  // pacibz
      0xd503237fU,  // pacibsp
      0xd503239fU,  // autiaz
      0xd50323bfU,  // autiasp
      0xd50323dfU,  // autibz
      0xd50323ffU,  // autibsp
      0xd503211fU,  // pacia1716
      0xd503215fU,  // pacib1716
      0xd503219fU,  // autia1716
      0xd50321dfU,  // autib1716
      // Authenticated returns & branches
      0xd65f0bffU,  // retaa
      0xd65f0fffU,  // retab
      0xd69f0bffU,  // eretaa
      0xd69f0fffU,  // eretab
      0xd61f081fU,  // braaz x0
      0xd61f0c3fU,  // brabz x1
      0xd63f081fU,  // blraaz x0
      0xd63f0c3fU,  // blrabz x1
      0xd71f0801U,  // braa x0, x1
      0xd71f0c01U,  // brab x0, x1
      0xd73f0801U,  // blraa x0, x1
      0xd73f0c01U,  // blrab x0, x1
      // Authenticated loads
      0xf8200420U,  // ldraa x0, [x1]
      0xf8a00c20U,  // ldrab x0, [x1]!
  };
  for (uint32_t w : kPacWords) {
    assert(hex_arm64_is_pac_word(w) == 1);
    assert(hex_arm64_is_decompiler_supported(w) == 0);
  }

  // Negative: standard non-PAC instructions (including nearby HINT/branch/load encodings) must return 0
  const uint32_t kNonPacWords[] = {
      0xd503201fU,  // nop
      0xd503241fU,  // bti
      0xd503245fU,  // bti c
      0xd503203fU,  // yield
      0xd65f03c0U,  // ret
      0xd65f0000U,  // ret x0
      0xd69f03e0U,  // eret
      0xd61f0000U,  // br x0
      0xd63f0000U,  // blr x0
      0x91000400U,  // add x0, x0, #1
      0x8b010000U,  // add x0, x0, x1
      0x9b017c00U,  // mul x0, x0, x1
      0xa9bf7bfdU,  // stp x29, x30, [sp, #-16]!
      0xa8c17bfdU,  // ldp x29, x30, [sp], #16
      0xf9400020U,  // ldr x0, [x1]
      0xf8400420U,  // ldr x0, [x1], #0
      0xf8626820U,  // ldr x0, [x1, x2]
      0xf8226820U,  // str x0, [x1, x2]
      0xdac00020U,  // rbit x0, x1
      0x9ac10800U,  // udiv x0, x0, x1
  };
  for (uint32_t w : kNonPacWords) {
    assert(hex_arm64_is_pac_word(w) == 0);
  }
  // All 86 real non-PAC ELF oracle words must also return 0
  for (const auto& tc : kRealElfOracle) {
    assert(hex_arm64_is_pac_word(tc.word) == 0);
  }
}

}  // namespace

static void test_rcpc_register_load_fixed_encoding() {
  for (uint32_t size = 0u; size < 4u; ++size) {
    const uint32_t word = 0x38bfc020u | (size << 30u);
    HexArm64Decoded decoded{};
    assert(hex::arm64::is_ldapr_insn(word));
    assert(hex_arm64_decode_word(word, 0x1000u, &decoded) == HEX_OK);
    assert(decoded.has_memory && decoded.memory.load && decoded.memory.size == (1u << size));
    assert(decoded.memory.atomic_op == HEX_ARM64_ATOMIC_ACQ_LOAD);
    for (uint32_t rs = 0u; rs < 31u; ++rs) {
      const uint32_t other = (word & ~(31u << 16u)) | (rs << 16u);
      assert(!hex::arm64::is_ldapr_insn(other));
      assert(hex_arm64_decode_word(other, 0x1000u, &decoded) == HEX_OK);
      assert(!decoded.has_memory || decoded.memory.atomic_op != HEX_ARM64_ATOMIC_ACQ_LOAD);
    }
  }
}

static void test_rcpc3_post_index_register_load() {
  // LLVM MC AArch64/armv8.9a-lrcpc3.s, plus the destination-ZR control.
  const struct {
    uint32_t word;
    uint8_t base, rt, size;
    const char* ops;
  } cases[] = {
    {0x99c00be3U, 31U, 3U, 4U, "w3, [sp], #0x4"},
    {0x99c009e3U, 15U, 3U, 4U, "w3, [x15], #0x4"},
    {0xd9c009e3U, 15U, 3U, 8U, "x3, [x15], #0x8"},
    {0xd9c009ffU, 15U, 31U, 8U, "xzr, [x15], #0x8"},
  };
  for (const auto& ex : cases) {
    HexArm64Decoded d{};
    assert(hex_arm64_decode_word(ex.word, 0x1000U, &d) == HEX_OK);
    assert(d.kind == HEX_ARM64_KIND_ATOMIC && d.cap == HEX_ARM64_CAP_FALLBACK);
    assert(d.has_memory && d.memory.load && d.memory.atomic && !d.memory.store);
    assert(d.memory.mode == HEX_ARM64_MEM_MODE_POST && d.memory.has_disp && d.memory.disp == ex.size);
    assert(d.memory.base == ex.base && d.memory.reg == ex.rt && d.memory.size == ex.size);
    assert(bool(d.memory.acquire) == (ex.rt != 31U));
    assert(d.memory.ordering == (ex.rt != 31U ? HEX_ARM64_ORDER_ACQUIRE : HEX_ARM64_ORDER_RELAXED));
    assert(std::strcmp(d.mn, "ldapr") == 0 && std::strcmp(d.ops, ex.ops) == 0);
    assert(hex::arm64::is_ldapr_insn(ex.word) && hex::arm64::is_ldapr_post_index(ex.word));
    assert(hex::arm64::classify_insn(ex.word) == hex::arm64::InsnClass::LOAD);
    const auto ru = hex::arm64::decode_reg_usage(ex.word);
    const uint32_t base_mask = ex.base < 31U ? 1U << ex.base : 0U;
    const uint32_t dest_mask = ex.rt < 31U ? 1U << ex.rt : 0U;
    assert(ru.gp_read == base_mask && ru.gp_base_read == base_mask);
    assert(ru.gp_write == (base_mask | dest_mask));
    assert(hex::arm64::gp_write_reg_mask(ex.word) == ru.gp_write);
  }
  // Raw overlapping encoding may write X0, but cannot establish an ABI return width.
  for (const uint32_t word : {0x99c00800U, 0xd9c00800U}) {
    const auto ru = hex::arm64::decode_reg_usage(word);
    assert(ru.gp_write == 1U && ru.ret_write_kind == 0U);
  }
  assert(hex::arm64::decode_reg_usage(0x99c00820U).ret_write_kind == 1U);
  assert(hex::arm64::decode_reg_usage(0xd9c00820U).ret_write_kind == 2U);
  // No fabricated post-index byte/halfword forms, and no neighboring group aliases.
  for (const uint32_t word : {0x19c009e3U, 0x59c009e3U, 0x99c005e3U,
                              0x99c109e3U, 0xd98009e3U, 0x99440a9cU}) {
    assert(!hex::arm64::is_ldapr_insn(word));
    HexArm64Decoded d{};
    assert(hex_arm64_decode_word(word, 0x1000U, &d) == HEX_OK);
    assert(std::strcmp(d.mn, "ldapr") != 0);
  }
}

static void test_audit_isa_decoder_and_reg_usage_fixes() {
  // 1. New instruction classifications in arm64_decode.cpp & arm64_insn_bits.hpp
  assert(hex_arm64_classify_word(0xf8bfc020U) == HEX_ARM64_KIND_ATOMIC);  // ldapr x0, [x1]
  assert(hex_arm64_classify_word(0xd9408020U) == HEX_ARM64_KIND_ATOMIC);  // ldapur x0, [x1, #8]
  assert(hex_arm64_classify_word(0xd9008020U) == HEX_ARM64_KIND_ATOMIC);  // stlur x0, [x1, #8]
  assert(hex_arm64_classify_word(0xf8200420U) == HEX_ARM64_KIND_LOAD);    // ldraa x0, [x1]
  assert(hex_arm64_classify_word(0xf8a00c20U) == HEX_ARM64_KIND_LOAD);    // ldrab x0, [x1]!
  assert(hex_arm64_classify_word(0x93c21020U) == HEX_ARM64_KIND_SHIFT);   // extr x0, x1, x2, #4
  assert(hex_arm64_classify_word(0x9a020020U) == HEX_ARM64_KIND_ARITH);   // adc x0, x1, x2
  assert(hex_arm64_classify_word(0xda020020U) == HEX_ARM64_KIND_ARITH);   // sbc x0, x1, x2
  assert(hex_arm64_classify_word(0xd4001001U) == HEX_ARM64_KIND_SYS);     // svc #0x80
  assert(hex_arm64_classify_word(0x4c407020U) == HEX_ARM64_KIND_LOAD);    // ld1 {v0.16b}, [x1]
  assert(hex_arm64_classify_word(0x4c007020U) == HEX_ARM64_KIND_STORE);   // st1 {v0.16b}, [x1]

  assert(hex::arm64::classify_insn(0xf8bfc020U) == hex::arm64::InsnClass::LOAD);
  assert(hex::arm64::classify_insn(0xd9408020U) == hex::arm64::InsnClass::LOAD);
  assert(hex::arm64::classify_insn(0xd9008020U) == hex::arm64::InsnClass::STORE);
  assert(hex::arm64::classify_insn(0xf8200420U) == hex::arm64::InsnClass::LOAD);
  assert(hex::arm64::classify_insn(0x93c21020U) == hex::arm64::InsnClass::BITWISE);
  assert(hex::arm64::classify_insn(0x9a020020U) == hex::arm64::InsnClass::ARITH);
  assert(hex::arm64::classify_insn(0xd4001001U) == hex::arm64::InsnClass::CRYPTO_SYS);
  assert(hex::arm64::classify_insn(0x4c407020U) == hex::arm64::InsnClass::LOAD);
  assert(hex::arm64::classify_insn(0x4c007020U) == hex::arm64::InsnClass::STORE);

  // 2. PACIA / AUTIA / XPACI must NOT be misclassified as SHIFT
  assert(hex_arm64_classify_word(0xdac10020U) == HEX_ARM64_KIND_SYS);  // pacia x0, x1
  assert(hex_arm64_classify_word(0xdac11020U) == HEX_ARM64_KIND_SYS);  // autia x0, x1
  assert(hex_arm64_classify_word(0xdac143e0U) == HEX_ARM64_KIND_SYS);  // xpaci x0
  assert(hex_arm64_classify_word(0x9ac23020U) == HEX_ARM64_KIND_SYS);  // pacga x0, x1, x2

  // 3. BRAA* in is_br_reg & decode_reg_usage
  {
    uint8_t rn = 0xffu;
    assert(hex::arm64::is_br_reg(0xd61f083fU, rn) && rn == 1u);  // braaz x1
    assert(hex::arm64::is_br_reg(0xd71f0843U, rn) && rn == 2u);  // braa x2, x3
    const auto u = hex::arm64::decode_reg_usage(0xd71f0843U);
    assert(u.is_branch && (u.gp_read & (1u << 2u)) != 0u && (u.gp_read & (1u << 3u)) != 0u);
  }

  // 4. signed_ext / sign_extend_to on single LDRSB/LDRSH/LDRSW + Rm/shift on register-indexed
  {
    HexArm64MemAccess m{};
    // ldrsw x0, [x1, #8] -> size=2, opc=2, unsigned offset imm12=2
    assert(hex_arm64_memory_access(0xb9800820U, &m) == 1);
    assert(m.load == 1 && m.size == 4 && m.signed_ext == 1 && m.sign_extend_to == 8 && m.disp == 8);
    // ldrsb w0, [x1, #1] -> size=0, opc=3
    assert(hex_arm64_memory_access(0x39c00420U, &m) == 1);
    assert(m.load == 1 && m.size == 1 && m.signed_ext == 1 && m.sign_extend_to == 4 && m.disp == 1);
    // ldrsw x0, [x1, x2, lsl #2] -> register-indexed
    assert(hex_arm64_memory_access(0xb8a27820U, &m) == 1);
    assert(m.load == 1 && m.indexed == 1 && m.has_reg2 == 1 && m.reg2 == 2 && m.disp == 2 &&
           m.signed_ext == 1 && m.sign_extend_to == 8);
  }

  // 5. decode_reg_usage: MADD/MSUB Ra, FCVT dst width, LDRSW 64-bit dest, pre/post-index
  {
    // madd x0, x1, x2, x3 -> reads x1, x2, x3; writes x0
    const auto u_madd = hex::arm64::decode_reg_usage(0x9b020c20U);
    assert((u_madd.gp_read & ((1u << 1) | (1u << 2) | (1u << 3))) == ((1u << 1) | (1u << 2) | (1u << 3)));
    assert((u_madd.gp_write & 1u) != 0u);

    // fcvt d0, s1 (ftype=0, opc=1 -> 0x1e22c020) -> 64-bit FP dest (ret_write_kind == 4)
    const auto u_fcvt_d = hex::arm64::decode_reg_usage(0x1e22c020U);
    assert((u_fcvt_d.fp_read & (1u << 1)) != 0u && (u_fcvt_d.fp_write & 1u) != 0u && u_fcvt_d.ret_write_kind == 4u);

    // fcvt s0, d1 (ftype=1, opc=0 -> 0x1e624020) -> 32-bit FP dest (ret_write_kind == 3)
    const auto u_fcvt_s = hex::arm64::decode_reg_usage(0x1e624020U);
    assert((u_fcvt_s.fp_read & (1u << 1)) != 0u && (u_fcvt_s.fp_write & 1u) != 0u && u_fcvt_s.ret_write_kind == 3u);

    // ldrsw x0, [x1, #8] -> 64-bit GP dest (ret_write_kind == 2)
    const auto u_ldrsw = hex::arm64::decode_reg_usage(0xb9800820U);
    assert(u_ldrsw.ret_write_kind == 2u);

    // ldr x0, [x1], #8 (post-index) & ldr x0, [x1, #8]! (pre-index)
    const auto m_post = hex::arm64::decode_imm_mem(0xf8408420U);
    assert(m_post.valid && !m_post.is_store && m_post.rt == 0 && m_post.rn == 1 && m_post.disp == 8);
    const auto m_pre = hex::arm64::decode_imm_mem(0xf8408c20U);
    assert(m_pre.valid && !m_pre.is_store && m_pre.rt == 0 && m_pre.rn == 1 && m_pre.disp == 8);
    const auto u_pre = hex::arm64::decode_reg_usage(0xf8408c20U);
    assert((u_pre.gp_write & (1u << 0)) != 0u && (u_pre.gp_write & (1u << 1)) != 0u);
  }

  // 6. hex_arm64_looks_like_end
  assert(hex_arm64_looks_like_end(0xd65f03c0U) == 1u);  // ret
  assert(hex_arm64_looks_like_end(0x14000002U) == 1u);  // b
  assert(hex_arm64_looks_like_end(0xd61f0100U) == 1u);  // br x8
  assert(hex_arm64_looks_like_end(0xd69f03e0U) == 1u);  // eret
  assert(hex_arm64_looks_like_end(0xd4200000U) == 1u);  // brk #0
  assert(hex_arm64_looks_like_end(0x91000400U) == 0u);  // add
}

static void test_reserved_encodings_and_registers() {
  using namespace hex::arm64;
  // PR #10194, DEC-004, DEC-R10-001/002 and DEC-R11-001/002.
  for (uint32_t w : {0xc8c00000u, 0x08800000u, 0x08000000u, 0x08407c00u, 0x08217c00u,
                     0x73000000u, 0x13400000u, 0x13200000u, 0x13008000u, 0x93000000u,
                     0x12400000u, 0x324003e0u, 0x7240001fu, 0x9200fc00u, 0x12007c00u,
                     0x1ea00800u, 0x1ea04000u, 0x1e3fc000u, 0x1ea02000u, 0x1e20201fu,
                     0x1ea01000u, 0x1ea00c00u, 0x1f800000u, 0x1ea00000u, 0x1e800000u,
                     0x1e000000u, 0x1e020000u, 0x1a800800u, 0x3a400010u, 0x3a400400u}) {
    HexArm64Decoded d{};
    assert(hex_arm64_decode_word(w, 0, &d) == HEX_OK);
    assert(d.kind == HEX_ARM64_KIND_OTHER && !d.has_memory);
    assert(!hex_arm64_is_decompiler_supported(w));
  }
  for (uint32_t w : {0x08007c00u, 0x08207c00u, 0x08a07c00u, 0xc8df7c00u, 0xc87f8440u}) {
    HexArm64MemAccess m{};
    assert(hex_arm64_classify_word(w) == HEX_ARM64_KIND_ATOMIC);
    assert(hex_arm64_memory_access(w, &m) && m.atomic);
  }
  assert(hex_arm64_classify_word(0x9340fc00u) == HEX_ARM64_KIND_SHIFT);
  assert(hex_arm64_classify_word(0x12007800u) == HEX_ARM64_KIND_LOGIC);
  assert(hex_arm64_classify_word(0x1a800400u) == HEX_ARM64_KIND_CSEL);
  assert(hex_arm64_classify_word(0x3a40080fu) == HEX_ARM64_KIND_CMP);
  assert(hex_arm64_classify_word(0x1ee00800u) == HEX_ARM64_KIND_FMUL); // FMUL H
  for (uint32_t w : {0x1e028000u, 0x9e020000u, 0x1e22c020u, 0x9eae0000u, 0x1e7e0000u})
    assert(hex_arm64_classify_word(w) == HEX_ARM64_KIND_FCONV);

  // DEC-001 and DEC-R10-003. The immediate labels the PAC context.
  for (uint32_t w : {0x5500201fu, 0x5520201fu, 0xd65f0be1u, 0xd65f0fe1u, 0xd69f0bffu, 0xd69f0fffu}) {
    HexArm64Decoded d{};
    assert(hex_arm64_decode_word(w, 0x10000u, &d) == HEX_OK);
    assert(d.kind == HEX_ARM64_KIND_RET && d.is_end && decode_reg_usage(w).is_ret);
    if ((w >> 24) == 0x55u) assert(d.has_target && d.target == 0xfc00u);
    else assert(!d.has_target);
  }
  assert(!is_ret(0x5500201eu));

  // DEC-002. RBIT, REV, LDAPR and CRC write Rd, except for ZR.
  for (uint32_t base : {0x5ac00000u, 0xdac00c00u, 0x38bfc000u, 0xf8bfc000u, 0x1ac04000u, 0x9ac05c00u}) {
    for (uint32_t rd = 0; rd < 32; ++rd) {
      const uint32_t mask = rd == 31 ? 0 : 1u << rd;
      assert(gp_write_reg_mask(base | rd) == mask);
      assert(decode_reg_usage(base | rd).gp_write == mask);
    }
  }
  assert(gp_write_reg_mask(0x5ac00c00u) == 0); // W REV64 unallocated
  assert(gp_write_reg_mask(0x1ac04c00u) == 0); // CRC32X requires sf
  assert(decode_reg_usage(0x1ac24020u).gp_read == 6u);
  // DEC-003 and DEC-005. Reject unallocated NEON and wrap lists after V31.
  for (uint32_t w : {0x0c001000u, 0x0d00e000u}) {
    assert(classify_insn(w) == InsnClass::OTHER);
    assert(decode_reg_usage(w).fp_read == 0);
  }
  assert(decode_reg_usage(0x4cc64bffu).fp_write == 0x80000003u);
  assert(decode_reg_usage(0x4c864bffu).fp_read == 0x80000003u);
  assert(decode_reg_usage(0x0dfeebffu).fp_write == 0x80000007u);
  assert(decode_reg_usage(0x4d401ca4u).fp_read == 0x10u); // LD1 preserves other lanes
}

// ARM64-R1D1-001/002, R2D1-001, R3D1-001/002/003. Encodings checked
// with llvm-mc-18 -triple aarch64 -mattr=+v9.5a,+cssc.
static void test_gp_clobbers() {
  using namespace hex::arm64;
  // DEC-R10-001/002. Compare all sf/opc/N/immr/imms combinations
  // against the ARM DecodeBitMasks element width and all-ones exclusion.
  for (unsigned fields = 0; fields < 65536; ++fields) {
    const unsigned width = fields & 0x8000 ? 64 : 32;
    const unsigned opc = (fields >> 13) & 3, n = (fields >> 12) & 1;
    const unsigned r = (fields >> 6) & 63, s = fields & 63;
    const unsigned bits = ((fields >> 13) << 29) | ((fields & 8191) << 10);
    const uint32_t bitfield = 0x13000000u | bits, logic = 0x12000000u | bits;
    const bool valid_field = opc != 3 && (32u << n) == width && r < width && s < width;
    unsigned element = 64;
    if (!n) {
      element = 32;
      while (element && (s & element)) element /= 2;
    }
    const bool valid_logic = element >= 2 && element <= width && s % element != element - 1;
    assert((hex_arm64_classify_word(bitfield) != HEX_ARM64_KIND_OTHER) == valid_field);
    assert((hex_arm64_classify_word(logic) != HEX_ARM64_KIND_OTHER) == valid_logic);
    assert(gp_write_reg_mask(bitfield) == unsigned(valid_field));
    assert(gp_write_reg_mask(logic) == unsigned(valid_logic));
  }
  for (unsigned sf : {0u, 1u}) {
    for (unsigned op = 0; op < 64; ++op) {
      const uint32_t w = 0x5ac00020u | (sf << 31) | (op << 10);
      const bool bit = op < 6 && (op != 3 || sf);
      const bool cssc = op >= 6 && op <= 8;
      assert(hex_arm64_classify_word(w) == (bit ? HEX_ARM64_KIND_SHIFT :
             cssc ? HEX_ARM64_KIND_ARITH : HEX_ARM64_KIND_OTHER));
      assert(gp_write_reg_mask(w) == (bit || cssc ? 1u : 0u));
      assert(hex_arm64_classify_word(w | 0x20000u) == HEX_ARM64_KIND_OTHER);
    }
    for (unsigned op = 0; op < 4; ++op) {
      for (uint32_t w : {0x1a020020u | op << 29, 0x1ac22020u | op << 10,
                         0x1ac26020u | op << 10}) {
        const uint32_t insn = w | sf << 31;
        auto usage = decode_reg_usage(insn);
        assert(usage.gp_read == 6 && usage.gp_write == 1);
        assert(gp_write_reg_mask(insn) == 1 && gp_write_reg_mask(insn | 31) == 0);
      }
    }
  }
  for (uint32_t w : {0x3a800000u, 0x1a800800u, 0x73000000u, 0x12007c00u})
    assert(!gp_write_reg_mask(w) && !decode_reg_usage(w).gp_write);
  assert(gp_write_reg_mask(0xd53bd040u) == 1 && !gp_write_reg_mask(0xd53bd05fu));
  assert(!gp_write_reg_mask(0xd51bd040u) && decode_reg_usage(0xd51bd040u).gp_read == 1);
  assert(gp_write_reg_mask(0xf9400020u) == 1 && gp_write_reg_mask(0xf8408420u) == 3);
  assert(gp_write_reg_mask(0xd9408020u) == 1 && gp_write_reg_mask(0xf8201c20u) == 3);
  assert(gp_write_reg_mask(0x4cdf7020u) == 2 && gp_write_reg_mask(0x4c9f7020u) == 2);

  // B10-010: LLVM 18 encodings with an ADRP X19 dependency.
  constexpr unsigned x19 = 1u << 19;
  for (uint32_t w : {0xc85f7c33u, 0x885ffc33u, 0xc8dffc33u, 0xc8137c22u,
                     0xc8b37c24u, 0xf8240033u, 0x9e660013u, 0x9eae0013u,
                     0x1e260013u, 0x1ee60013u, 0x9ee60013u, 0x9e780013u, 0x9e58f413u})
    assert(gp_write_reg_mask(w) == x19);
  assert(gp_write_reg_mask(0xc87fcc22u) == (x19 | 4u)); // LDAXP
  assert(gp_write_reg_mask(0x48327c24u) == (x19 | (x19 >> 1))); // CASP
  assert(gp_write_reg_mask(0xc8027c33u) == 4u); // STXR W2,X19,[X1]
  assert(!gp_write_reg_mask(0xc89ffc33u)); // STLR
  assert(decode_reg_usage(0xc85f7c33u).gp_base_read == 2u);
  assert(decode_reg_usage(0x9e660013u).fp_read == 1u);
  for (uint32_t w : {0x9e670260u, 0x9eaf0260u, 0x9e620260u, 0x9e42f660u}) {
    const auto usage = decode_reg_usage(w);
    assert(usage.gp_read == x19 && !usage.gp_write && usage.fp_write == 1);
    assert(usage.fp_read == unsigned(w == 0x9eaf0260u));
  }
  for (uint32_t w : {0x1e660013u, 0x9e260013u, 0xc85e7c33u, 0xc85f7833u, 0x48337c24u}) {
    assert(hex_arm64_classify_word(w) == HEX_ARM64_KIND_OTHER);
    assert(!gp_write_reg_mask(w));
  }

  // LDR W3,[X1]; ADD W3,W3,#1; <candidate>; STR W3,[X1].
  auto hits = [](uint32_t w) {
    uint32_t words[] = {0xb9400023u, 0x11000463u, w, 0xb9000023u};
    return scan_arm64_rmw_core(reinterpret_cast<const uint8_t*>(words), sizeof(words), nullptr, 0, nullptr);
  };
  // REG-EXTR: every sf/N/imm6 combination, including W #31 and #32.
  for (unsigned sf : {0u, 1u}) for (unsigned n : {0u, 1u}) {
    for (unsigned imm = 0; imm < 64; ++imm) {
      const unsigned w = 0x13800001u | (sf << 31) | (n << 22) | (imm << 10);
      const bool valid = sf == n && imm < (32u << sf);
      assert((hex_arm64_classify_word(w) == HEX_ARM64_KIND_SHIFT) == valid);
      assert(gp_write_reg_mask(w) == (valid ? 2u : 0u));
      assert(hits(w) == (valid ? 0u : 1u));
    }
  }
  for (uint32_t w : {0xd9408041u, 0xf8201c20u, 0x4cdf7020u, 0x4c9f7020u,
                     0x9ac22001u, 0x9a020001u, 0xd53bd041u})
    assert(hits(w) == 0);
  for (uint32_t w : {0xd9408020u, 0xf8201420u, 0x4c407020u, 0xd503201fu, 0x3a800001u})
    assert(hits(w) == 1);
}

// DEC-D2-002,005,006,007. All scalar precisions including the reserved type.
static void test_fp_usage() {
  using namespace hex::arm64;
  for (unsigned type = 0; type < 4; ++type) {
    const unsigned fp = type << 22;
    for (unsigned base : {0x1f020c20u, 0x1f228c20u, 0x1f220c20u, 0x1f028c20u,
                          0x1e220c20u, 0x1e226820u, 0x1e227820u}) {
      const uint32_t word = base | fp;
      const bool three = (word >> 24) == 0x1f;
      const auto u = decode_reg_usage(word);
      assert(u.fp_read == (type == 2 ? 0u : three ? 14u : 6u));
      assert(u.fp_write == (type != 2 ? 1u : 0u));
      assert(hex_arm64_classify_word(word) == (type == 2 ? HEX_ARM64_KIND_OTHER :
          three ? HEX_ARM64_KIND_FMUL : base == 0x1e220c20 ? HEX_ARM64_KIND_CSEL : HEX_ARM64_KIND_FARITH));
    }
  }
  assert(decode_reg_usage(0x1ee0c020u).fp_read == 2);
  assert(decode_reg_usage(0x1ee22020u).fp_read == 6);
  assert(decode_reg_usage(0x1eee1000u).fp_write == 1);
  auto q = decode_reg_usage(0x3ca37840u);
  assert(q.fp_read == 1 && q.gp_read == 12 && !q.fp_write && !q.gp_write);
  assert(decode_reg_usage(0x3ce37840u).fp_write == 1);
  assert(!decode_reg_usage(0x3ca33840u).fp_read);
  for (unsigned op = 0; op < 4; ++op) {
    const uint32_t w = 0x1c000080u | op << 30 | op;
    HexArm64Decoded d{};
    assert(hex_arm64_decode_word(w, 0x1000, &d) == HEX_OK);
    assert(decode_reg_usage(w).fp_write == (op < 3 ? 1u << op : 0u));
    if (op == 3) { assert(!d.has_memory && !d.has_target && !d.mn[0]); continue; }
    assert(d.has_memory && d.memory.load && d.memory.vector && d.memory.base == 255);
    assert(d.memory.size == (4u << op) && d.memory.disp == 16 && d.target == 0x1010);
    assert(!strcmp(d.mn, "ldr") && d.ops[0] == "sdq"[op] && d.ops[1] == '0' + op);
  }
}

// ARM64-MEM-001/002/004/006/007: independently enumerate all LSE
// opcodes, widths, order bits and both ordinary and zero destinations.
static void test_atomic_text() {
  static_assert(sizeof(HexArm64MemAccess) == 48 && offsetof(HexArm64MemAccess, disp) == 40);
  for (uint32_t opt : {2u, 3u, 6u, 7u}) {
    HexArm64MemAccess m{};
    assert(hex_arm64_memory_access(0xf8220820u | opt << 13, &m));
    assert(m.indexed && m.option == opt && m.reg2 == 2);
  }
  for (uint32_t w : {0x087f0440u, 0x08200440u, 0x08217c02u, 0x08207c01u, 0xf8209041u}) {
    HexArm64MemAccess m{};
    assert(!hex_arm64_memory_access(w, &m));
  }
  for (unsigned load : {0u, 1u}) {
    HexArm64MemAccess m{};
    const uint32_t w = 0xc89f7c20u | load << 22;
    assert(hex_arm64_memory_access(w, &m));
    assert(m.atomic_op == (load ? HEX_ARM64_ATOMIC_LDLAR : HEX_ARM64_ATOMIC_STLLR));
    assert(m.ordering == (load ? HEX_ARM64_ORDER_LIMITED_ACQUIRE : HEX_ARM64_ORDER_LIMITED_RELEASE));
    assert(!m.acquire && !m.release);
    assert(hex_arm64_memory_access(w | 0x8000, &m));
    assert(m.atomic_op == (load ? HEX_ARM64_ATOMIC_ACQ_LOAD : HEX_ARM64_ATOMIC_REL_STORE));
  }
  const char* ops[] = {"add", "clr", "eor", "set", "smax", "smin", "umax", "umin", "swp"};
  const char* order[] = {"", "l", "a", "al"};
  for (unsigned op = 0; op < 9; ++op)
    for (unsigned width = 0; width < 4; ++width)
      for (unsigned ord = 0; ord < 4; ++ord)
        for (unsigned rt : {1u, 31u}) {
          const uint32_t w = 0x38200040u | op << 12 | width << 30 | ord << 22 | rt;
          HexArm64Decoded d{};
          assert(hex_arm64_decode_word(w, 0, &d) == HEX_OK);
          assert(d.memory.acquire == (ord >= 2 && rt == 1) && d.memory.release == (ord & 1));
          const bool alias = op != 8 && rt == 31 && ord < 2;
          char name[16], operands[32];
          snprintf(name, sizeof(name), "%s%s%s%s", op == 8 ? "" : alias ? "st" : "ld",
                   ops[op], order[ord], width == 0 ? "b" : width == 1 ? "h" : "");
          const char* dst = width == 3 ? (rt == 1 ? "x1, " : "xzr, ") : (rt == 1 ? "w1, " : "wzr, ");
          snprintf(operands, sizeof(operands), "%c0, %s[x2]", width == 3 ? 'x' : 'w', alias ? "" : dst);
          assert(!strcmp(d.mn, name) && !strcmp(d.ops, operands));
        }
}

static void test_extended_text() {
  const struct { uint32_t word; uint8_t kind; const char* name; const char* operands; } cases[] = {
    {0xd69f03e0, HEX_ARM64_KIND_RET, "eret", ""},
    {0xd65f0bf0, HEX_ARM64_KIND_RET, "retaasppc", "x16"},
    {0xd65f0ff1, HEX_ARM64_KIND_RET, "retabsppc", "x17"},
    {0xd503233f, HEX_ARM64_KIND_SYS, "paciasp", ""},
    {0xd4000022, HEX_ARM64_KIND_SYS, "hvc", "#0x1"},
    {0xd4000023, HEX_ARM64_KIND_SYS, "smc", "#0x1"},
    {0xd4400020, HEX_ARM64_KIND_TRAP, "hlt", "#0x1"},
    {0xd5034fdf, HEX_ARM64_KIND_SYS, "msr", "daifset, #0xf"},
    {0xd53bd040, HEX_ARM64_KIND_SYS, "mrs", "x0, tpidr_el0"},
    {0xd5192384, HEX_ARM64_KIND_SYS, "msr", "s3_1_c2_c3_4, x4"},
    {0xd50f9643, HEX_ARM64_KIND_SYS, "sys", "#7, c9, c6, #2, x3"},
    {0xd52a6525, HEX_ARM64_KIND_SYS, "sysl", "x5, #2, c6, c5, #1"},
    {0xd503477f, HEX_ARM64_KIND_SYS, "msr", "svcrsmza, #0x1"},
    {0xa540a020, HEX_ARM64_KIND_LOAD, "ld1w", "{z0.s}, p0/z, [x1]"},
    {0xe540e020, HEX_ARM64_KIND_STORE, "st1w", "{z0.s}, p0, [x1]"},
    {0x2598e3e0, HEX_ARM64_KIND_SIMD, "ptrue", "p0.s"},
    {0xc00800ff, HEX_ARM64_KIND_SIMD, "zero", "{za}"},
    {0x80832040, HEX_ARM64_KIND_SIMD, "fmopa", "za0.s, p0/m, p1/m, z2.s, z3.s"},
    {0xdac01820, HEX_ARM64_KIND_ARITH, "ctz", "x0, x1"},
    {0x91ca0020, HEX_ARM64_KIND_ARITH, "smin", "x0, x1, #-0x80"},
    {0x1ac26c20, HEX_ARM64_KIND_ARITH, "umin", "w0, w1, w2"},
    {0xc8df7c20, HEX_ARM64_KIND_ATOMIC, "ldlar", "x0, [x1]"},
    {0xc89f7c20, HEX_ARM64_KIND_ATOMIC, "stllr", "x0, [x1]"},
    {0x08207c42, HEX_ARM64_KIND_ATOMIC, "casp", "w0, w1, w2, w3, [x2]"},
    {0xf8bfc020, HEX_ARM64_KIND_ATOMIC, "ldapr", "x0, [x1]"},
    {0x19400020, HEX_ARM64_KIND_ATOMIC, "ldapurb", "w0, [x1]"},
    {0x99800020, HEX_ARM64_KIND_ATOMIC, "ldapursw", "x0, [x1]"},
    {0xd90ff020, HEX_ARM64_KIND_ATOMIC, "stlur", "x0, [x1, #0xff]"},
    {0x5cffff01, HEX_ARM64_KIND_LITERAL, "ldr", "d1, #0xffe0"},
  };
  for (auto& ex : cases) {
    HexArm64Decoded d{};
    assert(hex_arm64_decode_word(ex.word, 0x10000, &d) == HEX_OK);
    assert(d.kind == ex.kind && !strcmp(d.mn, ex.name) && !strcmp(d.ops, ex.operands));
    assert(!d.cap && d.is_end == (d.kind == HEX_ARM64_KIND_RET || d.kind == HEX_ARM64_KIND_TRAP));
  }
  assert(hex_arm64_classify_word(0xd503201f) == HEX_ARM64_KIND_NOP);
  assert(hex_arm64_classify_word(0xd4400021) == HEX_ARM64_KIND_OTHER);
}

// C2-009..011. llvm-mc-18 -triple=aarch64 -mattr=+lse,+pauth,+rcpc,+rcpc-immo
static void test_scan_register_effects() {
  using namespace hex::arm64;
  auto rmw = [](uint32_t between) {
    // ldr w8,[x0]; sub w8,w8,#1; ...; str w8,[x0]
    const uint32_t code[] = {0xb9400008u, 0x51000508u, between, 0xb9000008u};
    return scan_arm64_rmw_core(reinterpret_cast<const uint8_t*>(code), sizeof(code), nullptr, 0, nullptr);
  };
  for (uint32_t w : {0xf8200420u, 0xf8a00420u, 0xf8bfc020u, 0xd9408020u, 0x99808020u,
                     0x9a020020u, 0x7a020020u, 0x18000080u, 0x58000080u, 0x98000080u,
                     0xf8210040u, 0xf8e10040u}) {
    assert(gp_write_reg_mask(w) == 1u && decode_reg_usage(w).gp_write == 1u);
    assert(rmw(w) == 0u);
    assert(gp_write_reg_mask(w | 31u) == 0u);
    assert(rmw(w | 31u) == 1u);
  }
  assert(gp_write_reg_mask(0xf8201c01u) == 3u); // LDRAA X1,[X0,#8]!
  for (uint32_t w : {0xf8201c01u, 0xf8a01c01u, 0xd9c00801u, 0x99c00801u}) {
    assert(decode_reg_usage(w).ret_write_kind == 2u); // X0 base updated
    assert(decode_reg_usage(w & ~1u).ret_write_kind == 0u); // constrained overlap
  }
  assert(decode_reg_usage(0xf8201401u).ret_write_kind == 0u); // no writeback
  assert(rmw(0xf8201c01u) == 0u);
  for (uint32_t w : {0xd9008020u, 0xd8000080u, 0x5c000080u, 0xfa430820u}) {
    assert(gp_write_reg_mask(w) == 0u && rmw(w) == 1u); // STLUR, PRFM, LDR D0, CCMP
  }
  for (uint32_t w : {0xb3740c40u, 0x33010c40u}) {
    const auto usage = decode_reg_usage(w);
    assert(usage.gp_read == 5u && usage.gp_write == 1u); // BFI/BFXIL
  }
  assert(decode_reg_usage(0xd3410c40u).gp_read == 4u); // UBFX
  assert(decode_reg_usage(0xfa430820u).gp_read == 2u);
  assert(decode_reg_usage(0xfa430020u).gp_read == 10u);
  for (uint32_t w : {0x18000080u, 0x58000080u, 0x98000080u, 0x1c000080u, 0x5c000080u,
                     0x9c000080u, 0xf8210040u, 0xf8e10040u}) {
    assert(classify_insn(w) == InsnClass::LOAD);
  }
  assert(decode_reg_usage(0x5c000080u).fp_write == 1u);
  assert(decode_reg_usage(0x98000080u).ret_write_kind == 2u);
  assert(decode_reg_usage(0xf8210040u).gp_read == 6u);
  assert(decode_reg_usage(0xf8210040u).gp_base_read == 4u);
  assert(classify_insn(0xf821005fu) == InsnClass::STORE); // STADD
  for (uint32_t w : {0xd8000080u, 0xdc000080u, 0x5ac00c00u, 0xf8219040u}) {
    assert(classify_insn(w) == InsnClass::OTHER);
  }
  for (uint32_t w : {0xdac00c41u, 0x5ac01041u, 0xdac00041u}) {
    assert(classify_insn(w) == InsnClass::BITWISE);
  }
}

int main() {
  test_gp_clobbers();
  test_fp_usage();
  test_atomic_text();
  test_extended_text();
  test_scan_register_effects();
  test_reserved_encodings_and_registers();
  test_real_elf_binaries_oracle_parity();
  test_capability_table_and_decompiler_gate();
  test_issue_regressions_and_formatting();
  test_arm64e_pac_recognition_and_gate();
  test_audit_isa_decoder_and_reg_usage_fixes();
  test_rcpc_register_load_fixed_encoding();
  test_rcpc3_post_index_register_load();
  std::printf("test_arm64_decode_native (86 real ELF words + capability gate + regressions + arm64e PAC + audit fixes, ASan+UBSan): ALL PASS\n");
  return 0;
}
