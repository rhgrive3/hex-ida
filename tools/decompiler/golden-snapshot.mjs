#!/usr/bin/env node
/**
 * ARM64 Decompiler Golden Snapshot & Manifest Tool (Phase 0 — S10).
 *
 * Executes `hex_engine_decompile_arm64` via `js/core/hex-engine-wasm.js`
 * across a curated, license-safe corpus of ARM64 functions covering:
 *   - T0 (Resident IR -> c_emitter strict primary path)
 *   - kPasses[0..11] (simple, memory, branch_loop, fp_atomic, calls,
 *     frame_bl, frame_vcall, frame_branch_bl, frame_multicall, objc,
 *     udf_tail, global_thunk)
 *   - kPasses[12] (ir_pipeline)
 *   - kPasses[13] (general)
 *
 * Usage:
 *   node tools/decompiler/golden-snapshot.mjs --update [--manifest <path>]
 *   node tools/decompiler/golden-snapshot.mjs --verify [--manifest <path>] [--shadow-report <path>]
 */

import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { getHexEngineExports } from '../../js/core/hex-engine-wasm.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(__dirname, '../..');
const DEFAULT_MANIFEST_PATH = path.join(
  REPO_ROOT,
  'tests/fixtures/decomp-golden/manifest.json',
);

const HEX_OK = 0;
const HEX_EMIT_FLAG_NONE = 0;
const HEX_EMIT_FLAG_JS_PARITY = 1;
const HEX_EMIT_FLAG_SWIFT_ABI = 16;
export const HEX_EMIT_FLAG_IR_SHADOW = 1 << 8; // 256

const TIER_NAMES = new Map([
  [0, 'T0'],
  [1, 'simple'],
  [2, 'memory'],
  [3, 'branch_loop'],
  [4, 'fp_atomic'],
  [5, 'calls'],
  [6, 'frame_bl'],
  [7, 'frame_vcall'],
  [8, 'frame_branch_bl'],
  [9, 'frame_multicall'],
  [10, 'objc'],
  [11, 'udf_tail'],
  [12, 'global_thunk'],
  [13, 'ir_pipeline'],
  [14, 'general'],
]);

const KPASSES_0_11_TIERS = [1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12];
const ALL_TIERS = [0, 1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14];

const textEncoder = new TextEncoder();
const textDecoder = new TextDecoder('utf-8');

/**
 * Format a uint32 instruction word as canonical lowercase 0x-prefixed 8-digit hex.
 * @param {number} w
 * @returns {string}
 */
function fmtWordHex(w) {
  return `0x${(w >>> 0).toString(16).padStart(8, '0')}`;
}

/**
 * Build synthetic >64-word ARM64 function for ir_pipeline (68 words: 64-bit ALU chain + branch).
 * @returns {number[]}
 */
function buildSyntheticIrPipeline68Words() {
  const words = [];
  // cmp x0, #0; b.eq +8; add x0, x0, #1
  words.push(0xf100001f, 0x54000040, 0x91000400);
  // 64x add x0, x0, #1 (straight-line SSA chain -> total 68 words > 64)
  for (let i = 0; i < 64; i += 1) {
    words.push(0x91000400);
  }
  words.push(0xd65f03c0); // ret
  return words;
}

/**
 * Build synthetic >64-word ARM64 function for general fallback (70 words: frame + bl + ALU + epilogue).
 * @returns {number[]}
 */
function buildSyntheticGeneral70Words() {
  const words = [
    0xa9bf7bfd, // stp x29, x30, [sp, #-0x10]!
    0x910003fd, // mov x29, sp
    0x94000080, // bl +0x200 (unsupported by ir_pipeline -> general)
  ];
  for (let i = 0; i < 65; i += 1) {
    words.push(0x91000400); // add x0, x0, #1
  }
  words.push(
    0xa8c17bfd, // ldp x29, x30, [sp], #0x10
    0xd65f03c0, // ret
  );
  return words;
}

/**
 * License-safe ARM64 golden corpus sourced exclusively from repository unit tests
 * and synthetic ARM64 instruction sequences.
 */
const GOLDEN_CORPUS = [
  // --- T0: Resident IR -> c_emitter strict primary path ---
  {
    id: 't0_01_add_pair',
    name: 'add_pair',
    base: '0x100000440',
    emit_flags: HEX_EMIT_FLAG_JS_PARITY,
    target_path: 'T0',
    source: 'cpp/tests/test_engine_runtime_native.cpp',
    words: [0x0b010000, 0xd65f03c0],
  },
  {
    id: 't0_02_ret42',
    name: 'ret42',
    base: '0x2000',
    emit_flags: HEX_EMIT_FLAG_JS_PARITY,
    target_path: 'T0',
    source: 'cpp/tests/test_engine_runtime_native.cpp',
    words: [0x52800540, 0xd65f03c0],
  },
  {
    id: 't0_03_const_fold',
    name: 'const_fold',
    base: '0x2100',
    emit_flags: HEX_EMIT_FLAG_NONE,
    target_path: 'T0',
    source: 'cpp/tests/test_engine_runtime_native.cpp',
    words: [0x52800140, 0x52800281, 0x0b010000, 0xd65f03c0],
  },
  {
    id: 't0_04_sub_add_chain',
    name: 'sub_add_chain',
    base: '0x3000',
    emit_flags: HEX_EMIT_FLAG_NONE,
    target_path: 'T0',
    source: 'synthetic:arm64_t0_alu',
    words: [0x91000400, 0x8b010000, 0xcb020000, 0xd65f03c0],
  },

  // --- kPasses[0]: simple ---
  {
    id: 'p00_simple_01_ret_only',
    name: '__cxa_pure_virtual',
    base: '0x21029c',
    emit_flags: HEX_EMIT_FLAG_JS_PARITY,
    target_path: 'simple',
    source: 'cpp/tests/test_arm64_simple_emit_native.cpp',
    words: [0xd65f03c0],
  },
  {
    id: 'p00_simple_02_atexit_wzr',
    name: 'atexit',
    base: '0x210268',
    emit_flags: HEX_EMIT_FLAG_JS_PARITY,
    target_path: 'simple',
    source: 'cpp/tests/test_arm64_simple_emit_native.cpp',
    words: [0x2a1f03e0, 0xd65f03c0],
  },
  {
    id: 'p00_simple_03_arithmetic_wrap',
    name: 'arithmetic_wrap',
    base: '0x1000',
    emit_flags: HEX_EMIT_FLAG_JS_PARITY,
    target_path: 'simple',
    source: 'cpp/tests/test_arm64_simple_emit_native.cpp',
    words: [0x12800000, 0x11000400, 0xd65f03c0],
  },
  {
    id: 'p00_simple_04_bkey_frame_zero',
    name: '_bkey_fn',
    base: '0x4000b0',
    emit_flags: HEX_EMIT_FLAG_JS_PARITY,
    target_path: 'simple',
    source: 'cpp/tests/test_arm64_simple_emit_native.cpp',
    words: [0xa9bf7bfd, 0x910003fd, 0x2a1f03e0, 0xa8c17bfd, 0xd65f03c0],
  },

  // --- kPasses[1]: memory ---
  {
    id: 'p01_memory_01_threaded_int_entry',
    name: 'entry',
    base: '0x1000',
    emit_flags: HEX_EMIT_FLAG_JS_PARITY,
    target_path: 'memory',
    source: 'cpp/tests/test_arm64_memory_emit_native.cpp',
    words: [3531865609, 2432713001, 4177527785, 3596551104],
  },
  {
    id: 'p01_memory_02_copy_word',
    name: 'copy_word',
    base: '0x1034',
    emit_flags: HEX_EMIT_FLAG_JS_PARITY,
    target_path: 'memory',
    source: 'cpp/tests/test_arm64_memory_emit_native.cpp',
    words: [4181721097, 4177526825, 3596551104],
  },
  {
    id: 'p01_memory_03_memory_forward',
    name: 'memory_forward',
    base: '0x1024',
    emit_flags: HEX_EMIT_FLAG_JS_PARITY,
    target_path: 'memory',
    source: 'cpp/tests/test_arm64_memory_emit_native.cpp',
    words: [3506455551, 4177527776, 4181722081, 2432698400, 2432713727, 3596551104],
  },
  {
    id: 'p01_memory_04_read_fields',
    name: 'read_fields',
    base: '0x210270',
    emit_flags: HEX_EMIT_FLAG_JS_PARITY,
    target_path: 'memory',
    source: 'cpp/tests/test_arm64_memory_emit_native.cpp',
    words: [692134920, 185073952, 3596551104],
  },
  {
    id: 'p01_memory_05_thing_update',
    name: '_ZNK5Thing6updateEi',
    base: '0x2102a8',
    emit_flags: HEX_EMIT_FLAG_JS_PARITY,
    target_path: 'memory',
    source: 'cpp/tests/test_arm64_memory_emit_native.cpp',
    words: [692134920, 184615176, 185139456, 3596551104],
  },

  // --- kPasses[2]: branch_loop (6..9 words) ---
  {
    id: 'p02_branch_loop_01_conditional_value',
    name: 'conditional_value',
    base: '0x100c',
    emit_flags: HEX_EMIT_FLAG_JS_PARITY,
    target_path: 'branch_loop',
    source: 'cpp/tests/test_arm64_branch_emit_native.cpp',
    words: [0xf100001f, 0x54000060, 0x91000400, 0x14000002, 0xd1000400, 0xd65f03c0],
  },
  {
    id: 'p02_branch_loop_02_sum_to',
    name: '_sum_to',
    base: '0x100000450',
    emit_flags: HEX_EMIT_FLAG_JS_PARITY,
    target_path: 'branch_loop',
    source: 'cpp/tests/test_arm64_branch_emit_native.cpp',
    words: [
      0x52800002, 0x52800021, 0x6b00003f, 0x5400008c, 0x0b010042,
      0x11000421, 0x17fffffc, 0x2a0203e0, 0xd65f03c0,
    ],
  },

  // --- kPasses[3]: fp_atomic (2..6 words) ---
  {
    id: 'p03_fp_atomic_01_scalar_arith',
    name: 'fp_scalar_arith',
    base: '0x1000',
    emit_flags: HEX_EMIT_FLAG_JS_PARITY,
    target_path: 'fp_atomic',
    source: 'cpp/tests/test_arm64_fp_atomic_emit_native.cpp',
    words: [509749280, 3596551104],
  },
  {
    id: 'p03_fp_atomic_02_compare_branch',
    name: 'fp_compare_branch',
    base: '0x1008',
    emit_flags: HEX_EMIT_FLAG_JS_PARITY,
    target_path: 'fp_atomic',
    source: 'cpp/tests/test_arm64_fp_atomic_emit_native.cpp',
    words: [509681664, 1409286240, 509753376, 3596551104, 509741088, 3596551104],
  },
  {
    id: 'p03_fp_atomic_03_acquire_load',
    name: 'acquire_load',
    base: '0x1028',
    emit_flags: HEX_EMIT_FLAG_JS_PARITY,
    target_path: 'fp_atomic',
    source: 'cpp/tests/test_arm64_fp_atomic_emit_native.cpp',
    words: [3370122272, 3596551104],
  },
  {
    id: 'p03_fp_atomic_04_release_store',
    name: 'release_store',
    base: '0x1030',
    emit_flags: HEX_EMIT_FLAG_JS_PARITY,
    target_path: 'fp_atomic',
    source: 'cpp/tests/test_arm64_fp_atomic_emit_native.cpp',
    words: [3365927968, 3596551104],
  },

  // --- kPasses[4]: calls (5..64 words) ---
  {
    id: 'p04_calls_01_dispatch_entry',
    name: 'entry',
    base: '0x1000',
    emit_flags: HEX_EMIT_FLAG_JS_PARITY,
    target_path: 'calls',
    source: 'cpp/tests/test_arm64_call_emit_native.cpp',
    words: [
      0xa9bf7bfd, 0xd2821009, 0x9240000a, 0xd37df14a, 0x8b0a0129, 0xf940012b,
      0xd63f0160, 0xa8c17bfd, 0xd65f03c0, 0xd503201f, 0xd503201f, 0xd503201f,
    ],
  },
  {
    id: 'p04_calls_02_dispatch_entry_none_flags',
    name: 'dispatch_entry_default',
    base: '0x1000',
    emit_flags: HEX_EMIT_FLAG_NONE,
    target_path: 'calls',
    source: 'cpp/tests/test_arm64_call_emit_native.cpp',
    words: [
      0xa9bf7bfd, 0xd2821009, 0x9240000a, 0xd37df14a, 0x8b0a0129, 0xf940012b,
      0xd63f0160, 0xa8c17bfd, 0xd65f03c0, 0xd503201f, 0xd503201f, 0xd503201f,
    ],
  },

  // --- kPasses[5]: frame_bl (7..11 words) ---
  {
    id: 'p05_frame_bl_01_greet',
    name: '_greet',
    base: '0x100000474',
    emit_flags: HEX_EMIT_FLAG_JS_PARITY,
    target_path: 'frame_bl',
    source: 'cpp/tests/test_arm64_frame_bl_emit_native.cpp',
    words: [
      0xa9bf7bfd, 0x910003fd, 0x90000000, 0x91152000,
      0x9400002e, 0xa8c17bfd, 0xd65f03c0,
    ],
  },
  {
    id: 'p05_frame_bl_02_direct_call',
    name: 'direct_call',
    base: '0x103c',
    emit_flags: HEX_EMIT_FLAG_JS_PARITY,
    target_path: 'frame_bl',
    source: 'cpp/tests/test_arm64_frame_bl_emit_native.cpp',
    words: [
      0xa9bf7bfd, 0x910003fd, 0xaa0103e0, 0xaa0203e1,
      0x94000004, 0x91000400, 0xa8c17bfd, 0xd65f03c0,
    ],
  },
  {
    id: 'p05_frame_bl_03_threaded_mem_entry',
    name: 'entry',
    base: '0x1000',
    emit_flags: HEX_EMIT_FLAG_JS_PARITY,
    target_path: 'frame_bl',
    source: 'cpp/tests/test_arm64_frame_bl_emit_native.cpp',
    words: [
      0xa9be7bfd, 0x910003fd, 0xd283fe09, 0x91004129, 0xf9000be9, 0xf9400be0,
      0x94000005, 0xf9000be0, 0xf9400be0, 0xa8c27bfd, 0xd65f03c0,
    ],
  },

  // --- kPasses[6]: frame_vcall (8..10 words) ---
  {
    id: 'p06_frame_vcall_01_virtual_call',
    name: 'virtual_call',
    base: '0x21027c',
    emit_flags: HEX_EMIT_FLAG_JS_PARITY,
    target_path: 'frame_vcall',
    source: 'cpp/tests/test_arm64_frame_vcall_emit_native.cpp',
    words: [
      0xa9bf7bfd, 0x910003fd, 0xf9400008, 0x528000e1,
      0xf9400108, 0xd63f0100, 0xa8c17bfd, 0xd65f03c0,
    ],
  },
  {
    id: 'p06_frame_vcall_02_thing_interact',
    name: '_ZNK5Thing8interactEP4Base',
    base: '0x2102bc',
    emit_flags: HEX_EMIT_FLAG_JS_PARITY,
    target_path: 'frame_vcall',
    source: 'cpp/tests/test_arm64_frame_vcall_emit_native.cpp',
    words: [
      0xa9bf7bfd, 0x910003fd, 0xf9400029, 0xaa0103e8, 0xb9400c01,
      0xaa0803e0, 0xf9400129, 0xd63f0120, 0xa8c17bfd, 0xd65f03c0,
    ],
  },

  // --- kPasses[7]: frame_branch_bl (20 words) ---
  {
    id: 'p07_frame_branch_bl_01_apply_damage',
    name: '_apply_damage',
    base: '0x100000490',
    emit_flags: HEX_EMIT_FLAG_JS_PARITY,
    target_path: 'frame_branch_bl',
    source: 'cpp/tests/test_arm64_frame_branch_bl_emit_native.cpp',
    words: [
      2847833085, 2432697341, 4177529824, 3107987464, 3107988489,
      453606441, 1258881288, 3103793160, 1895825695, 1409286284,
      1384120328, 4181724128, 3103793160, 3103789032, 2415919104,
      2434191360, 2483027995, 3107983328, 2831318013, 3596551104,
    ],
  },

  // --- kPasses[8]: frame_multicall (22..64 words) ---
  {
    id: 'p08_frame_multicall_01_main',
    name: '_main',
    base: '0x1000004e0',
    emit_flags: HEX_EMIT_FLAG_JS_PARITY,
    target_path: 'frame_multicall',
    source: 'cpp/tests/test_arm64_frame_multicall_emit_native.cpp',
    words: [
      0xa9bc7bfd, 0x910003fd, 0x52800060, 0x52800081, 0x97ffffd4,
      0xb9000be0, 0x52800140, 0x97ffffd5, 0xb9400be1, 0x0b010000,
      0xb9000fe0, 0x97ffffda, 0x52800c80, 0xb90033e0, 0x52800060,
      0xb90037e0, 0x910043e0, 0x528000e1, 0x97ffffda, 0xb9400fe0,
      0xa8c47bfd, 0xd65f03c0, 0xd503201f,
    ],
  },

  // --- kPasses[9]: objc (8..14 words) ---
  {
    id: 'p09_objc_01_foo_count',
    name: '-[Foo count]',
    base: '0x20',
    emit_flags: HEX_EMIT_FLAG_JS_PARITY,
    target_path: 'objc',
    source: 'cpp/tests/test_arm64_objc_emit_native.cpp',
    words: [
      0xd10043ff, 0xaa0003e8, 0xb9000fe8, 0xaa0103e8, 0xb9000be8, 0xb9400fe8,
      0x90000009, 0xb9800129, 0x8b090108, 0xb9400100, 0x910043ff, 0xd65f03c0,
    ],
  },
  {
    id: 'p09_objc_02_foo_set_count',
    name: '-[Foo setCount:]',
    base: '0x50',
    emit_flags: HEX_EMIT_FLAG_JS_PARITY,
    target_path: 'objc',
    source: 'cpp/tests/test_arm64_objc_emit_native.cpp',
    words: [
      0xd10043ff, 0xaa0003e8, 0xb9000fe8, 0xaa0103e8, 0xb9000be8, 0xb90007e2,
      0xb94007e8, 0xb9400fe9, 0x9000000a, 0xb980014a, 0x8b0a0129, 0xb9000128,
      0x910043ff, 0xd65f03c0,
    ],
  },
  {
    id: 'p09_objc_03_foo_cat_p',
    name: '-[Foo(Cat) p]',
    base: '0x88',
    emit_flags: HEX_EMIT_FLAG_JS_PARITY,
    target_path: 'objc',
    source: 'cpp/tests/test_arm64_objc_emit_native.cpp',
    words: [
      0xd10043ff, 0xaa0003e8, 0xb9000fe8, 0xaa0103e8,
      0xb9000be8, 0x528000e0, 0x910043ff, 0xd65f03c0,
    ],
  },

  // --- kPasses[10]: udf_tail (3..64 words) ---
  {
    id: 'p10_udf_tail_01_copy_word',
    name: 'copy_word',
    base: '0x1038',
    emit_flags: HEX_EMIT_FLAG_JS_PARITY,
    target_path: 'udf_tail',
    source: 'cpp/tests/test_arm64_udf_emit_native.cpp',
    words: [
      0xd1000400, 0xd65f03c0,
      0x00000000, 0x00000000, 0x00000000, 0x00000000, 0x00000000,
      0x00000000, 0x00000000, 0x00000000, 0x00000000, 0x00000000,
      0x00000000, 0x00000000, 0x00000000, 0x00000000, 0x00000000,
      0x00000000, 0x00000000, 0x00000000, 0x00000000, 0x00000000,
    ],
  },
  {
    id: 'p10_udf_tail_02_bump_page',
    name: '_bump_page',
    base: '0x2000',
    emit_flags: HEX_EMIT_FLAG_NONE,
    target_path: 'udf_tail',
    source: 'cpp/tests/test_arm64_udf_emit_native.cpp',
    words: [0x91400400, 0xd65f03c0, 0x00000001, 0x0000beef, 0x0000ffff],
  },

  // --- kPasses[11]: global_thunk (2..64 words) ---
  {
    id: 'p11_global_thunk_01_adrp_add_getter',
    name: 'sub_1002606d0',
    base: '0x1002606d0',
    emit_flags: HEX_EMIT_FLAG_NONE,
    target_path: 'global_thunk',
    source: 'cpp/tests/test_arm64_global_thunk_emit_native.cpp',
    words: [0xb0009f80, 0x9116c000, 0xd65f03c0],
  },
  {
    id: 'p11_global_thunk_02_frame_bl_tail',
    name: 'sub_100000',
    base: '0x100000',
    emit_flags: HEX_EMIT_FLAG_NONE,
    target_path: 'global_thunk',
    source: 'cpp/tests/test_arm64_global_thunk_emit_native.cpp',
    words: [0xa9bf7bfd, 0x910003fd, 0x94000040, 0xa8c17bfd, 0x14000080],
  },

  // --- kPasses[12]: ir_pipeline (1..512 words) ---
  {
    id: 'p12_ir_pipeline_01_sdiv64',
    name: 'test_sdiv64',
    base: '0x1000',
    emit_flags: HEX_EMIT_FLAG_NONE,
    target_path: 'ir_pipeline',
    source: 'tests/deep-audit-r15.test.mjs',
    words: [0x91000400, 0x9ac10c00, 0x91000800, 0xd65f03c0],
  },
  {
    id: 'p12_ir_pipeline_02_udiv64',
    name: 'test_udiv64',
    base: '0x1000',
    emit_flags: HEX_EMIT_FLAG_NONE,
    target_path: 'ir_pipeline',
    source: 'tests/deep-audit-r15.test.mjs',
    words: [0x91000400, 0x9ac10800, 0x91000800, 0xd65f03c0],
  },
  {
    id: 'p12_ir_pipeline_03_sdiv32',
    name: 'test_sdiv32',
    base: '0x2000',
    emit_flags: HEX_EMIT_FLAG_NONE,
    target_path: 'ir_pipeline',
    source: 'tests/deep-audit-r15.test.mjs',
    words: [0x11000400, 0x1ac10c00, 0x11000800, 0xd65f03c0],
  },
  {
    id: 'p12_ir_pipeline_04_swift_abi_x20_x22',
    name: 'swift_self_async',
    base: '0x4000',
    emit_flags: HEX_EMIT_FLAG_SWIFT_ABI,
    target_path: 'ir_pipeline',
    source: 'cpp/tests/test_arm64_swift_abi_native.cpp',
    words: [0x8b140000, 0x8b160000, 0xd65f03c0],
  },
  {
    id: 'p12_ir_pipeline_05_large_68w',
    name: 'ir_large_alu_68w',
    base: '0x5000',
    emit_flags: HEX_EMIT_FLAG_NONE,
    target_path: 'ir_pipeline',
    source: 'synthetic:arm64_ir_pipeline_68w',
    words: buildSyntheticIrPipeline68Words(),
  },

  // --- kPasses[13]: general (1..8192 words) ---
  {
    id: 'p13_general_01_simd_vector_add',
    name: 'simd_vector_add',
    base: '0x1020',
    emit_flags: HEX_EMIT_FLAG_NONE,
    target_path: 'general',
    source: 'cpp/tests/test_arm64_fp_atomic_emit_native.cpp',
    words: [1319273504, 3596551104],
  },
  {
    id: 'p13_general_02_frame_adrp_bl_ret',
    name: 'sub_100ca89cc',
    base: '0x100ca89cc',
    emit_flags: HEX_EMIT_FLAG_JS_PARITY,
    target_path: 'general',
    source: 'cpp/tests/test_arm64_general_emit_native.cpp',
    words: [
      0xa9bf7bfd, 0x910003fd, 0xd00062a0, 0x91066000,
      0x941311a9, 0xd2800001, 0xa8c17bfd, 0xd65f03c0,
    ],
  },
  {
    id: 'p13_general_03_adrp_xzr_qstore_ldar',
    name: 'sub_1008b0830',
    base: '0x1008b0830',
    emit_flags: HEX_EMIT_FLAG_NONE,
    target_path: 'general',
    source: 'cpp/tests/test_arm64_general_emit_native.cpp',
    words: [
      0x90000008, 0xf9439108, 0xf9400108, 0xf0ffffe9, 0xf940093f,
      0x3d800920, 0xc8dffd29, 0xf9400129, 0xd65f03c0,
    ],
  },
  {
    id: 'p13_general_04_mixed_div_csel_ldnp_fcvt',
    name: 'mixed_general_ops',
    base: '0x10000',
    emit_flags: HEX_EMIT_FLAG_NONE,
    target_path: 'general',
    source: 'cpp/tests/test_arm64_general_emit_native.cpp',
    words: [
      0x5400006e, 0x1ac12000, 0x1ac12400, 0x9ac12800, 0x1ac12800,
      0x1ac10800, 0x9ac10c00, 0x9100401f, 0xf10043ff, 0x9a810000,
      0x1a9f17e4, 0x927cedff, 0xf9800000, 0xa8410402, 0xa9410400,
      0x1e650003, 0xd65f03c0,
    ],
  },
  {
    id: 'p13_general_05_large_70w',
    name: 'general_large_call_70w',
    base: '0x20000',
    emit_flags: HEX_EMIT_FLAG_NONE,
    target_path: 'general',
    source: 'synthetic:arm64_general_70w',
    words: buildSyntheticGeneral70Words(),
  },
];

/**
 * Convert an array of uint32 words to canonical little-endian byte Buffer and SHA-256 hex digest.
 * @param {number[]} words
 * @returns {{ bytes: Buffer, sha256: string }}
 */
function wordsToInputDigest(words) {
  const bytes = Buffer.alloc(words.length * 4);
  for (let i = 0; i < words.length; i += 1) {
    bytes.writeUInt32LE(words[i] >>> 0, i * 4);
  }
  const sha256 = crypto.createHash('sha256').update(bytes).digest('hex');
  return { bytes, sha256 };
}

/**
 * Parse words_hex array from manifest back into uint32 numbers.
 * @param {string[]} wordsHex
 * @returns {number[]}
 */
function parseWordsHex(wordsHex) {
  if (!Array.isArray(wordsHex) || wordsHex.length === 0) {
    throw new Error('words_hex must be a non-empty array');
  }
  return wordsHex.map((h, idx) => {
    if (typeof h !== 'string' || !/^(0x)?[0-9a-fA-F]{1,8}$/.test(h)) {
      throw new Error(`Invalid words_hex[${idx}]: ${String(h)}`);
    }
    return Number.parseInt(h, 16) >>> 0;
  });
}

/**
 * Count lines in UTF-8 output text.
 * @param {Buffer} outputBytes
 * @returns {number}
 */
function countLines(outputBytes) {
  if (outputBytes.length === 0) return 0;
  const text = textDecoder.decode(outputBytes);
  return text.split('\n').length;
}

const C_CAST_RE =
  /(?<![A-Za-z0-9_])\(\s*(?:const\s+|volatile\s+|struct\s+|union\s+|enum\s+)?(?:(?:unsigned|signed)\s+)?(?:long\s+long|long\s+int|long|short\s+int|short|char|int|float|double|void|bool|_Bool|size_t|ssize_t|ptrdiff_t|uintptr_t|intptr_t|u?int(?:8|16|32|64|128)(?:_t)?|__int(?:8|16|32|64|128)|id|SEL|Class)(?:\s*\*+\s*(?:const|volatile|restrict)?)*\s*\)(?=\s*[A-Za-z0-9_(*&~!+\-])/g;

const UNKNOWN_INSN_RE = /\b__asm(?:__)?\b|\bUDF\b/g;

/**
 * Strip C block/line comments and string/char literals while preserving line breaks.
 * @param {string} src
 * @returns {string}
 */
function stripCommentsAndStrings(src) {
  return src.replace(
    /\/\*[\s\S]*?\*\/|\/\/[^\n]*|"(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*'/g,
    (match) => (match.includes('\n') ? match.replace(/[^\n]/g, ' ') : ' '),
  );
}

/**
 * Compute deterministic quality metrics for emitted C pseudocode.
 * @param {Buffer | Uint8Array | string} output
 * @returns {{ goto_count: number, cast_count: number, line_count: number, unknown_insn_count: number }}
 */
export function computeQualityMetrics(output) {
  const text = typeof output === 'string'
    ? output
    : (output.length === 0 ? '' : textDecoder.decode(output));
  const lineCount = text.length === 0 ? 0 : text.split('\n').length;
  const cleaned = stripCommentsAndStrings(text);
  const codeLines = cleaned
    .split('\n')
    .filter((line) => !/^\s*(?:#|typedef\b|extern\b)/.test(line))
    .join('\n');
  const gotoCount = (codeLines.match(/\bgoto\b/g) || []).length;
  const castCount = (codeLines.match(C_CAST_RE) || []).length;
  const unknownInsnCount = (text.match(UNKNOWN_INSN_RE) || []).length;
  return {
    goto_count: gotoCount,
    cast_count: castCount,
    line_count: lineCount,
    unknown_insn_count: unknownInsnCount,
  };
}

/**
 * Read IR shadow stats from WASM if `hex_engine_ir_shadow_stats` is exported.
 * Safely returns `{ present: false, attempted: false, succeeded: null }` when unexported.
 * @param {Record<string, any>} ex
 * @returns {{ present: boolean, attempted: boolean, succeeded: boolean | null }}
 */
function readIrShadowStats(ex) {
  if (typeof ex.hex_engine_ir_shadow_stats !== 'function') {
    return { present: false, attempted: false, succeeded: null };
  }
  try {
    if (ex.hex_engine_ir_shadow_stats.length === 0) {
      const packed = ex.hex_engine_ir_shadow_stats() | 0;
      const attempted = packed !== 0;
      const succeeded = attempted ? packed > 0 : null;
      return { present: true, attempted, succeeded };
    }
    const outSize = 168;
    const outPtr = ex.hex_engine_scratch_alloc(outSize);
    if (!outPtr) {
      return { present: true, attempted: false, succeeded: null };
    }
    new Uint8Array(ex.memory.buffer, outPtr, outSize).fill(0);
    const rc = ex.hex_engine_ir_shadow_stats(outPtr);
    if (rc !== HEX_OK) {
      return { present: true, attempted: false, succeeded: null };
    }
    const dv = new DataView(ex.memory.buffer);
    const magic = dv.getUint32(outPtr, true);
    const HEX_IR_SHADOW_STATS_MAGIC = 0x53524948;
    if (magic === HEX_IR_SHADOW_STATS_MAGIC) {
      const totalRuns = dv.getUint32(outPtr + 12, true);
      const succeededCount = dv.getUint32(outPtr + 16, true);
      const lastStatus = dv.getInt32(outPtr + 24, true);
      const attempted = totalRuns > 0;
      const succeeded = attempted ? (succeededCount > 0 && lastStatus === HEX_OK) : null;
      return { present: true, attempted, succeeded };
    }
    const attemptedCount = dv.getUint32(outPtr, true);
    const succeededCount = dv.getUint32(outPtr + 4, true);
    const attempted = attemptedCount > 0;
    const succeeded = attempted ? succeededCount > 0 : null;
    return { present: true, attempted, succeeded };
  } catch {
    return { present: true, attempted: false, succeeded: null };
  }
}

function tierNameFor(tier) {
  if (tier === null || tier === undefined) return 'unknown';
  return TIER_NAMES.get(tier) || `tier_${tier}`;
}

function computeSuccessRate(attempted, succeeded) {
  if (attempted <= 0) return null;
  return Number((succeeded / attempted).toFixed(6));
}

function buildTierGroupSummary(tiers, functionRecords) {
  const tierSet = new Set(tiers);
  let functionCount = 0;
  let shadowAttempted = 0;
  let shadowSucceeded = 0;
  for (const rec of functionRecords) {
    if (tierSet.has(rec.tier)) {
      functionCount += 1;
      if (rec.shadow_attempted) {
        shadowAttempted += 1;
        if (rec.shadow_succeeded === true) {
          shadowSucceeded += 1;
        }
      }
    }
  }
  return {
    tiers: [...tiers],
    function_count: functionCount,
    shadow_attempted: shadowAttempted,
    shadow_succeeded: shadowSucceeded,
    shadow_success_rate: computeSuccessRate(shadowAttempted, shadowSucceeded),
  };
}

/**
 * Invoke `hex_engine_decompile_arm64` via the loaded WASM exports.
 * Safely captures `hex_engine_decompile_last_tier` if exported, otherwise returns `tier: null`.
 *
 * @param {Record<string, any>} ex
 * @param {{ words: number[], base: string, name: string, emit_flags: number }} entry
 * @returns {{ status: number, tier: number | string | null, outputBytes: Buffer, outputSha256: string, lineCount: number }}
 */
function runDecompileOnce(ex, entry) {
  const { words, base, name, emit_flags } = entry;
  ex.hex_engine_scratch_reset();

  const codeByteLen = words.length * 4;
  const codePtr = ex.hex_engine_scratch_alloc(codeByteLen);
  if (!codePtr) {
    throw new Error(`hex_engine_scratch_alloc(${codeByteLen}) failed for ${name}`);
  }

  const nameBytes = textEncoder.encode(name);
  const namePtr = ex.hex_engine_scratch_alloc(nameBytes.length + 1);
  if (!namePtr) {
    throw new Error(`hex_engine_scratch_alloc(${nameBytes.length + 1}) failed for ${name}`);
  }

  const dv = new DataView(ex.memory.buffer);
  for (let i = 0; i < words.length; i += 1) {
    dv.setUint32(codePtr + i * 4, words[i] >>> 0, true);
  }
  const memU8 = new Uint8Array(ex.memory.buffer);
  memU8.set(nameBytes, namePtr);
  memU8[namePtr + nameBytes.length] = 0;

  const status = ex.hex_engine_decompile_arm64(
    codePtr,
    words.length,
    BigInt(base),
    namePtr,
    nameBytes.length,
    emit_flags >>> 0,
  );

  const hasTierExport = typeof ex.hex_engine_decompile_last_tier === 'function';
  const tier = hasTierExport ? ex.hex_engine_decompile_last_tier() : null;

  if (status !== HEX_OK) {
    return {
      status,
      tier,
      outputBytes: Buffer.alloc(0),
      outputSha256: '',
      lineCount: 0,
    };
  }

  const ptr = ex.hex_engine_decompile_get_text_ptr();
  const len = ex.hex_engine_decompile_get_text_len();
  // Copy bytes out of WASM linear memory so subsequent calls cannot overwrite them.
  const outputBytes = Buffer.from(new Uint8Array(ex.memory.buffer, ptr, len));
  const outputSha256 = crypto.createHash('sha256').update(outputBytes).digest('hex');
  const lineCount = countLines(outputBytes);

  return {
    status,
    tier,
    outputBytes,
    outputSha256,
    lineCount,
  };
}

function loadWasmExports() {
  const ex = getHexEngineExports();
  if (!ex || typeof ex.hex_engine_decompile_arm64 !== 'function') {
    throw new Error('Failed to load hex_engine_decompile_arm64 from js/core/hex-engine-wasm.js');
  }
  if (typeof ex.hex_engine_init === 'function') {
    const initRc = ex.hex_engine_init();
    if (initRc !== HEX_OK) {
      throw new Error(`hex_engine_init() failed with status ${initRc}`);
    }
  }
  return ex;
}

function printSummary(label, entries, observedTiers, hasTierExport, determinismPassed) {
  const pathCounts = new Map();
  for (const e of entries) {
    const p = e.target_path || 'unknown';
    pathCounts.set(p, (pathCounts.get(p) || 0) + 1);
  }

  const tierCounts = new Map();
  for (const t of observedTiers) {
    const key = t === null ? 'null (unexported)' : String(t);
    tierCounts.set(key, (tierCounts.get(key) || 0) + 1);
  }

  console.log(`[golden-snapshot] ${label}: ${entries.length} functions`);
  if (determinismPassed !== null) {
    console.log(
      `[golden-snapshot] determinism (2x run byte match): ${determinismPassed}/${entries.length} (${((determinismPassed / entries.length) * 100).toFixed(1)}%)`,
    );
  }
  console.log(
    `[golden-snapshot] hex_engine_decompile_last_tier exported: ${hasTierExport ? 'yes' : 'no'}`,
  );
  console.log('[golden-snapshot] tier distribution:');
  for (const [k, v] of [...tierCounts.entries()].sort((a, b) => a[0].localeCompare(b[0]))) {
    console.log(`  - ${k}: ${v}`);
  }
  console.log('[golden-snapshot] target_path coverage:');
  for (const [k, v] of pathCounts.entries()) {
    console.log(`  - ${k}: ${v}`);
  }
}

function runUpdate(manifestPath) {
  const ex = loadWasmExports();
  const hasTierExport = typeof ex.hex_engine_decompile_last_tier === 'function';

  // Ensure corpus IDs are unique and sorted deterministically.
  const seenIds = new Set();
  const sortedCorpus = [...GOLDEN_CORPUS].sort((a, b) => a.id.localeCompare(b.id));
  const functions = [];
  const observedTiers = [];

  for (const item of sortedCorpus) {
    if (seenIds.has(item.id)) {
      throw new Error(`Duplicate corpus id: ${item.id}`);
    }
    seenIds.add(item.id);

    const words = item.words.map((w) => w >>> 0);
    const { sha256: inputSha256 } = wordsToInputDigest(words);

    // Run twice even during --update to guarantee golden outputs are deterministic.
    const run1 = runDecompileOnce(ex, {
      words,
      base: item.base,
      name: item.name,
      emit_flags: item.emit_flags,
    });
    const run2 = runDecompileOnce(ex, {
      words,
      base: item.base,
      name: item.name,
      emit_flags: item.emit_flags,
    });

    if (run1.status !== HEX_OK || run2.status !== HEX_OK) {
      throw new Error(
        `Decompile failed for ${item.id} (${item.name}): status run1=${run1.status}, run2=${run2.status}`,
      );
    }
    if (Buffer.compare(run1.outputBytes, run2.outputBytes) !== 0 || run1.tier !== run2.tier) {
      throw new Error(`Non-deterministic output detected during --update for ${item.id}`);
    }

    observedTiers.push(run1.tier);
    functions.push({
      id: item.id,
      name: item.name,
      base: item.base,
      words_hex: words.map(fmtWordHex),
      input_sha256: inputSha256,
      emit_flags: item.emit_flags,
      expected_tier: run1.tier,
      output_sha256: run1.outputSha256,
      output_bytes: run1.outputBytes.length,
      line_count: run1.lineCount,
      target_path: item.target_path,
      source: item.source,
    });
  }

  const manifest = {
    schema_version: 1,
    arch: 'arm64',
    engine_entry: 'hex_engine_decompile_arm64',
    tier_export_present: hasTierExport,
    function_count: functions.length,
    functions,
  };

  fs.mkdirSync(path.dirname(manifestPath), { recursive: true });
  fs.writeFileSync(manifestPath, `${JSON.stringify(manifest, null, 2)}\n`, 'utf8');

  printSummary('UPDATED', functions, observedTiers, hasTierExport, functions.length);
  console.log(`[golden-snapshot] wrote ${path.relative(REPO_ROOT, manifestPath)}`);
}

function runVerify(manifestPath, { shadowReportPath = null } = {}) {
  if (!fs.existsSync(manifestPath)) {
    throw new Error(`Manifest not found: ${manifestPath}`);
  }
  const manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8'));
  if (!manifest || !Array.isArray(manifest.functions) || manifest.functions.length === 0) {
    throw new Error('Manifest is missing a non-empty functions array');
  }

  const ex = loadWasmExports();
  const hasTierExport = typeof ex.hex_engine_decompile_last_tier === 'function';
  const hasShadowExport = typeof ex.hex_engine_ir_shadow_stats === 'function';
  const failures = [];
  const observedTiers = [];
  let determinismPassed = 0;

  const shadowRecords = [];
  let g8MismatchCount = 0;
  const qualityTotals = {
    goto_count: 0,
    cast_count: 0,
    line_count: 0,
    unknown_insn_count: 0,
  };

  for (const entry of manifest.functions) {
    const label = `${entry.id} (${entry.name})`;
    let words;
    try {
      words = parseWordsHex(entry.words_hex);
    } catch (err) {
      failures.push(`${label}: ${err.message}`);
      continue;
    }

    const { sha256: actualInputSha256 } = wordsToInputDigest(words);
    if (actualInputSha256 !== entry.input_sha256) {
      failures.push(
        `${label}: input_sha256 mismatch (expected ${entry.input_sha256}, got ${actualInputSha256})`,
      );
      continue;
    }

    const run1 = runDecompileOnce(ex, {
      words,
      base: entry.base,
      name: entry.name,
      emit_flags: entry.emit_flags,
    });
    const run2 = runDecompileOnce(ex, {
      words,
      base: entry.base,
      name: entry.name,
      emit_flags: entry.emit_flags,
    });

    if (run1.status !== HEX_OK || run2.status !== HEX_OK) {
      failures.push(`${label}: decompile returned non-OK status (run1=${run1.status}, run2=${run2.status})`);
      continue;
    }

    const bytesMatch = Buffer.compare(run1.outputBytes, run2.outputBytes) === 0;
    const tierMatchBetweenRuns = run1.tier === run2.tier;
    if (!bytesMatch || !tierMatchBetweenRuns) {
      failures.push(
        `${label}: non-deterministic output across 2 runs (bytesMatch=${bytesMatch}, tier1=${run1.tier}, tier2=${run2.tier})`,
      );
      continue;
    }
    determinismPassed += 1;
    observedTiers.push(run1.tier);

    if (run1.outputSha256 !== entry.output_sha256) {
      failures.push(
        `${label}: output_sha256 mismatch (expected ${entry.output_sha256}, got ${run1.outputSha256})`,
      );
    }
    if (run1.outputBytes.length !== entry.output_bytes) {
      failures.push(
        `${label}: output_bytes mismatch (expected ${entry.output_bytes}, got ${run1.outputBytes.length})`,
      );
    }
    if (run1.lineCount !== entry.line_count) {
      failures.push(
        `${label}: line_count mismatch (expected ${entry.line_count}, got ${run1.lineCount})`,
      );
    }
    if (entry.expected_tier !== null && entry.expected_tier !== undefined) {
      if (!hasTierExport) {
        failures.push(
          `${label}: manifest expects tier=${entry.expected_tier} but hex_engine_decompile_last_tier is not exported`,
        );
      } else if (run1.tier !== entry.expected_tier) {
        failures.push(
          `${label}: tier mismatch (expected ${entry.expected_tier}, got ${run1.tier})`,
        );
      }
    }

    if (shadowReportPath !== null) {
      if (typeof ex.hex_engine_ir_shadow_reset === 'function') {
        ex.hex_engine_ir_shadow_reset();
      }
      const shadowEmitFlags = ((entry.emit_flags >>> 0) | HEX_EMIT_FLAG_IR_SHADOW) >>> 0;
      const shadowRun = runDecompileOnce(ex, {
        words,
        base: entry.base,
        name: entry.name,
        emit_flags: shadowEmitFlags,
      });
      const shadowStats = readIrShadowStats(ex);

      const g8ByteIdentical =
        shadowRun.status === HEX_OK &&
        shadowRun.tier === run1.tier &&
        Buffer.compare(run1.outputBytes, shadowRun.outputBytes) === 0;

      if (!g8ByteIdentical) {
        g8MismatchCount += 1;
        failures.push(
          `${label}: G8 shadow invariance violated (status=${shadowRun.status}, tier=${shadowRun.tier} vs ${run1.tier}, sha=${shadowRun.outputSha256} vs ${run1.outputSha256})`,
        );
      }

      const quality = computeQualityMetrics(run1.outputBytes);
      qualityTotals.goto_count += quality.goto_count;
      qualityTotals.cast_count += quality.cast_count;
      qualityTotals.line_count += quality.line_count;
      qualityTotals.unknown_insn_count += quality.unknown_insn_count;

      shadowRecords.push({
        id: entry.id,
        name: entry.name,
        target_path: entry.target_path,
        tier: run1.tier,
        tier_name: tierNameFor(run1.tier),
        emit_flags: entry.emit_flags >>> 0,
        shadow_emit_flags: shadowEmitFlags,
        output_bytes: run1.outputBytes.length,
        output_sha256: run1.outputSha256,
        g8_byte_identical: g8ByteIdentical,
        shadow_attempted: shadowStats.present ? shadowStats.attempted : false,
        shadow_succeeded: shadowStats.present ? shadowStats.succeeded : null,
        quality,
      });
    }
  }

  printSummary(
    failures.length === 0 ? 'VERIFY PASS' : 'VERIFY FAIL',
    manifest.functions,
    observedTiers,
    hasTierExport,
    determinismPassed,
  );

  if (shadowReportPath !== null) {
    const sortedRecords = [...shadowRecords].sort((a, b) => a.id.localeCompare(b.id));
    const observedTierSet = new Set(ALL_TIERS);
    for (const rec of sortedRecords) {
      if (typeof rec.tier === 'number') observedTierSet.add(rec.tier);
    }
    const sortedTierIds = [...observedTierSet].sort((a, b) => a - b);
    const byTier = sortedTierIds.map((tierId) => {
      const group = buildTierGroupSummary([tierId], sortedRecords);
      return {
        tier: tierId,
        tier_name: tierNameFor(tierId),
        function_count: group.function_count,
        shadow_attempted: group.shadow_attempted,
        shadow_succeeded: group.shadow_succeeded,
        shadow_success_rate: group.shadow_success_rate,
      };
    });

    const report = {
      schema_version: 1,
      arch: manifest.arch || 'arm64',
      engine_entry: manifest.engine_entry || 'hex_engine_decompile_arm64',
      shadow_flag: HEX_EMIT_FLAG_IR_SHADOW,
      tier_export_present: hasTierExport,
      shadow_export_present: hasShadowExport,
      function_count: sortedRecords.length,
      g8_byte_identical: g8MismatchCount === 0 && sortedRecords.length === manifest.functions.length,
      g8_mismatch_count: g8MismatchCount,
      tier_groups: {
        t0: buildTierGroupSummary([0], sortedRecords),
        kPasses_0_11: buildTierGroupSummary(KPASSES_0_11_TIERS, sortedRecords),
        ir_pipeline: buildTierGroupSummary([13], sortedRecords),
        general: buildTierGroupSummary([14], sortedRecords),
        all: buildTierGroupSummary(sortedTierIds, sortedRecords),
      },
      by_tier: byTier,
      quality_totals: qualityTotals,
      functions: sortedRecords,
    };

    fs.mkdirSync(path.dirname(shadowReportPath), { recursive: true });
    fs.writeFileSync(shadowReportPath, `${JSON.stringify(report, null, 2)}\n`, 'utf8');

    console.log(
      `[golden-snapshot] shadow report: shadow_export_present=${hasShadowExport}, g8_byte_identical=${report.g8_byte_identical} (mismatches=${g8MismatchCount})`,
    );
    console.log(
      `[golden-snapshot] quality totals: goto=${qualityTotals.goto_count}, cast=${qualityTotals.cast_count}, lines=${qualityTotals.line_count}, unknown_insn=${qualityTotals.unknown_insn_count}`,
    );
    console.log(`[golden-snapshot] wrote shadow report: ${shadowReportPath}`);
  }

  if (failures.length > 0) {
    console.error(`[golden-snapshot] ${failures.length} failure(s):`);
    for (const f of failures) {
      console.error(`  FAIL: ${f}`);
    }
    process.exitCode = 1;
  }
}

function parseArgs(argv) {
  let mode = null;
  let manifestPath = DEFAULT_MANIFEST_PATH;
  let shadowReportPath = null;

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--update') {
      if (mode) throw new Error('Specify only one of --update or --verify');
      mode = 'update';
    } else if (arg === '--verify') {
      if (mode) throw new Error('Specify only one of --update or --verify');
      mode = 'verify';
    } else if (arg === '--manifest') {
      const next = argv[i + 1];
      if (!next) throw new Error('--manifest requires a file path');
      manifestPath = path.resolve(process.cwd(), next);
      i += 1;
    } else if (arg === '--shadow-report') {
      const next = argv[i + 1];
      if (!next) throw new Error('--shadow-report requires a file path');
      shadowReportPath = path.resolve(process.cwd(), next);
      i += 1;
    } else if (arg === '--help' || arg === '-h') {
      mode = 'help';
    } else {
      throw new Error(`Unknown argument: ${arg}`);
    }
  }
  if (!mode && shadowReportPath !== null) {
    mode = 'verify';
  }
  if (mode === 'update' && shadowReportPath !== null) {
    throw new Error('--shadow-report cannot be combined with --update');
  }
  return { mode, manifestPath, shadowReportPath };
}

function main() {
  const { mode, manifestPath, shadowReportPath } = parseArgs(process.argv.slice(2));
  if (!mode || mode === 'help') {
    console.log(
      'Usage: node tools/decompiler/golden-snapshot.mjs (--update | --verify) [--manifest <path>] [--shadow-report <path>]',
    );
    if (!mode) process.exitCode = 1;
    return;
  }
  if (mode === 'update') {
    runUpdate(manifestPath);
  } else if (mode === 'verify') {
    runVerify(manifestPath, { shadowReportPath });
  }
}

const isDirectRun =
  process.argv[1] &&
  path.resolve(process.argv[1]) === path.resolve(fileURLToPath(import.meta.url));

if (isDirectRun) {
  try {
    main();
  } catch (err) {
    console.error(`[golden-snapshot] ERROR: ${err instanceof Error ? err.message : String(err)}`);
    process.exitCode = 1;
  }
}
