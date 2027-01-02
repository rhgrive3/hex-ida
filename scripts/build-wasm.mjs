import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { gzipSync } from 'node:zlib';
import { compilerCommand } from '../tools/ci/compiler-cache.mjs';
import { createWasmInventory, prepareWasmOutputs } from '../tools/ci/wasm-inventory.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

const LLVM_FALLBACK_DIRS = [
  '/usr/lib/llvm-18/bin',
  '/usr/lib/llvm-17/bin',
  '/usr/lib/llvm-16/bin',
  '/usr/lib/llvm-15/bin',
  '/usr/lib/llvm-14/bin',
];

function resolveWasmTool(name) {
  const pathEntries = String(process.env.PATH || '').split(path.delimiter).filter(Boolean);
  for (const dir of [...pathEntries, ...LLVM_FALLBACK_DIRS]) {
    const candidate = path.join(dir, name);
    if (fs.existsSync(candidate)) return candidate;
  }
  return name;
}

const CLANG = resolveWasmTool('clang');
const CLANGXX = resolveWasmTool('clang++');
const WASM_LD = resolveWasmTool('wasm-ld');
const WASM_OPT = resolveWasmTool('wasm-opt');
const TOOL_ENV = (() => {
  const current = String(process.env.PATH || '').split(path.delimiter).filter(Boolean);
  const extras = LLVM_FALLBACK_DIRS.filter((dir) => fs.existsSync(dir) && !current.includes(dir));
  return extras.length ? { ...process.env, PATH: [...current, ...extras].join(path.delimiter) } : process.env;
})();

// Cache explicit single-TU compilations only. Keep the existing combined
// link invocation unless the separate-object experiment is explicitly enabled.
function runWasmCompiler(compiler,args,options){
  const invocation=compilerCommand(compiler,args,options.env);
  return execFileSync(invocation.command,invocation.args,{...options,env:invocation.env});
}

// 1,280 pages. Equal to HEX_WASM_MAX_MEMORY_BYTES in hex_runtime_profile.hpp.
export const HEX_ENGINE_MAX_MEMORY_BYTES = 80 * 1024 * 1024;

// Legacy C WASM targets (built automatically when source files are present).
const LEGACY_C_TARGETS = [
  {
    name: 'byte-search',
    src: 'wasm/byte_search.c',
    outJs: 'js/platform/byte-search-wasm.js',
    simd: true,
    initialMemory: 262144,
    maxMemory: 67108864,
    exports: ['get_heap_base', 'find_one', 'find_all'],
  },
  {
    name: 'string-scan',
    src: 'wasm/string_scan.c',
    outJs: 'js/bytesource/string-scan-wasm.js',
    simd: true,
    initialMemory: 524288,
    maxMemory: 67108864,
    exports: ['get_heap_base', 'scan_ascii_runs'],
  },
  {
    name: 'sat-solver',
    src: 'wasm/sat_solver.c',
    outJs: 'js/symbolic/solver/sat-wasm.js',
    simd: false,
    initialMemory: 1048576,
    maxMemory: 268435456,
    exports: [
      'get_heap_base',
      'sat_reset',
      'sat_init',
      'sat_solve_slice',
      'sat_get_assignment_ptr',
      'sat_get_decisions',
      'sat_get_propagations',
    ],
  },
  {
    name: 'fnv64',
    src: 'wasm/fnv64.c',
    outJs: 'js/core/identity/fnv64-wasm.js',
    simd: false,
    initialMemory: 262144,
    maxMemory: 16777216,
    exports: ['get_heap_base', 'fnv64_update'],
  },
];

// C++20 unified hex_engine.wasm sources.
const HEX_ENGINE_CPP_SRCS = [
  'cpp/src/core/identity_engine.cpp',
  'cpp/src/core/page_broker.cpp',
  'cpp/src/cfg/cfg_engine.cpp',
  'cpp/src/cfg/loop_engine.cpp',
  'cpp/src/binary/image_store.cpp',
  'cpp/src/targets/arm64_decode.cpp',
  'cpp/src/targets/x86_64_decode.cpp',
  'cpp/src/semantics/resident_ir.cpp',
  'cpp/src/decompiler/ir_optimizer.cpp',
  'cpp/src/decompiler/c_emitter.cpp',
  'cpp/src/abi/arm64_abi_classifier.cpp',
  'cpp/src/abi/arm64_abi_wasm_bridge.cpp',
  'cpp/src/decompiler/ir/arm64_decode.cpp',
  'cpp/src/decompiler/ir/arm64_callee_reads.cpp',
  'cpp/src/decompiler/ir/ir_frame_display.cpp',
  'cpp/src/decompiler/ir/ir_global_display.cpp',
  'cpp/src/decompiler/ir/ir_ssa.cpp',
  'cpp/src/decompiler/ir/ir_shadow.cpp',
  'cpp/src/decompiler/ir/ir_call_abi.cpp',
  'cpp/src/decompiler/ir/ir_type_env.cpp',
  'cpp/src/decompiler/ir/ir_types.cpp',
  'cpp/src/decompiler/ir/ir_structurer.cpp',
  'cpp/src/decompiler/ir/c_printer.cpp',
  'cpp/src/decompiler/ir/ir_expr_simplify.cpp',
  'cpp/src/decompiler/ir/ir_naming.cpp',
  'cpp/src/decompiler/ir/ir_objc_swift.cpp',
  'cpp/src/decompiler/ir/ir_c_backend.cpp',
  'cpp/src/decompiler/ir/ir_ssa_call_abi.cpp',
  'cpp/src/decompiler/ir/ir_ssa_types.cpp',
  'cpp/src/decompiler/ir/ir_ctype_bridge.cpp',
  'cpp/src/decompiler/ir/ir_c_validate.cpp',
  'cpp/src/decompiler/ir/ir_decompile.cpp',
  'cpp/src/decompiler/passes/arm64_ir_pipeline.cpp',
];

const OPTIONAL_TARGET_SRCS = [
  'cpp/src/targets/x86_64_decomp.cpp',
  'cpp/src/targets/x86_64_semantic_emit.cpp',
  'cpp/src/targets/riscv64_decode.cpp',
  'cpp/src/binary/string_scanner.cpp',
  'cpp/src/binary/crypto_entropy_scanner.cpp',
  'cpp/src/binary/elf_symbols.cpp',
  'cpp/src/core/byte_search.cpp',
  'cpp/src/core/sha256.cpp',
  'cpp/src/analysis/rmw_field_scanner.cpp',
  'cpp/src/analysis/field_access_verifier.cpp',
  'cpp/src/analysis/vtable_rtti_scanner.cpp',
  'cpp/src/analysis/vtable_ref_scanner.cpp',
  'cpp/src/analysis/arm64_program_scan.cpp',
  'cpp/src/analysis/function_discovery.cpp',
  'cpp/src/analysis/auto_control.cpp',
  'cpp/src/analysis/auto_fusion.cpp',
  'cpp/src/analysis/auto_function.cpp',
  'cpp/src/analysis/auto_shapes.cpp',
  'cpp/src/analysis/auto_threshold.cpp',
  'cpp/src/analysis/auto_threshold_sources.cpp',
  'cpp/src/analysis/state_key_scan.cpp',
  'cpp/src/analysis/state_key_rank.cpp',
  'cpp/src/analysis/member_scan.cpp',
  'cpp/src/analysis/member_rank.cpp',
  'cpp/src/analysis/evidence_strings.cpp',
  'cpp/src/analysis/auto_role.cpp',
  'cpp/src/analysis/auto_tiny.cpp',
  'cpp/src/analysis/auto_depth_state.cpp',
  'cpp/src/analysis/auto_bone_coords.cpp',
  'cpp/src/analysis/auto_visibility.cpp',
  'cpp/src/analysis/auto_view_proj.cpp',
  'cpp/src/analysis/auto_aim_assist.cpp',
  'cpp/src/analysis/auto_graphics_leads.cpp',
  'cpp/src/analysis/auto_structure.cpp',
  'cpp/src/analysis/auto_tree.cpp',
  'cpp/src/analysis/auto_xref.cpp',
  'cpp/src/analysis/auto_rtti.cpp',
  'cpp/src/analysis/auto_objc.cpp',
  'cpp/src/analysis/auto_purpose.cpp',
  'cpp/src/analysis/auto_summary.cpp',
  'cpp/src/analysis/auto_verify.cpp',
  'cpp/src/analysis/auto_operation.cpp',
  'cpp/src/analysis/auto_rank_text.cpp',
  'cpp/src/analysis/auto_rank_score.cpp',
  'cpp/src/analysis/auto_rank.cpp',
  'cpp/src/analysis/auto_evidence.cpp',
  'cpp/src/analysis/auto_phi.cpp',
  'cpp/src/analysis/auto_links.cpp',
  'cpp/src/analysis/auto_recognition.cpp',
  'cpp/src/analysis/func_fingerprint.cpp',
  'cpp/src/analysis/jumptable_scanner.cpp',
  'cpp/src/analysis/abi_param_scanner.cpp',
  'cpp/src/analysis/const_table_scanner.cpp',
  'cpp/src/analysis/callgraph_metrics_wasm.cpp',
  'cpp/src/analysis/behavior_classifier.cpp',
  'cpp/src/analysis/x86_64_rmw_scanner.cpp',
  'cpp/src/analysis/objc_swift_metadata_scanner.cpp',
  // v6 Beyond-IDA C++20 modules (Tracks 1-5)
  'cpp/src/analysis/type_arena.cpp',
  'cpp/src/analysis/sig_prop_wasm.cpp',
  'cpp/src/analysis/til_engine.cpp',
  'cpp/src/analysis/bitfield_struct_scanner.cpp',
  'cpp/src/analysis/hexsig_engine.cpp',
  'cpp/src/analysis/sparse_switch_lsda.cpp',
  'cpp/src/recovery/manual_segment_map.cpp',
  'cpp/src/recovery/func_chunk_cfg.cpp',
  'cpp/src/recovery/custom_abi_spec.cpp',
  'cpp/src/decompiler/region_decomp.cpp',
  'cpp/src/decompiler/stack_web.cpp',
  'cpp/src/decompiler/asm_island.cpp',
  'cpp/src/decompiler/typed_emit_ctx.cpp',
  'cpp/src/decompiler/user_context.cpp',
  'cpp/src/decompiler/user_context_apply.cpp',
  'cpp/src/cfg/cff_unflatten.cpp',
  'cpp/src/decompiler/mba_simplifier.cpp',
  'cpp/src/analysis/arm64_softfloat.cpp',
  'cpp/src/analysis/mini_arm64_emu.cpp',
  'cpp/src/analysis/deobf_eval_arm64.cpp',
];

const OPTIONAL_RUNTIME_SRCS = [
  'cpp/src/engine_runtime.cpp',
];

// REG-WASM-SIZE-HEADROOM: the 4 MiB raw cap was hit twice (PR #10016: 4,194,430
// bytes; #10101: 4,220,632 bytes) and patched one file at a time. At 7ec90de the
// engine was 4,114,680 bytes (98.1%), so any ordinary source PR could overflow.
// Decompiler/ABI units run once per opened function and are built for size; the
// three units that dominate decompile time stay at -Os, because -Oz there costs
// ~18% on large functions. Decoders, scanners, hashing, CFG and paging stay at
// -O3: they run over whole binaries. Only code generation changes, never
// semantics. Regression: tests/wasm-size-opt-levels.test.mjs.
const HEX_ENGINE_OS_SRCS = new Set([
  'cpp/src/decompiler/ir/ir_ssa.cpp',
  'cpp/src/decompiler/ir/ir_c_backend.cpp',
  'cpp/src/decompiler/ir/c_printer.cpp',
]);
const HEX_ENGINE_OZ_SRC = /^cpp\/src\/(?:decompiler\/|abi\/|targets\/x86_64_(?:decomp|semantic_emit)\.cpp$)/;

// REG-WASM-GZIP-HEADROOM: the callee-argument, bulk auto-analysis and native
// display work each fit alone, but together reached 1,582,454 gzip bytes
// against the 1,572,864 cap. These units handle one function, type or user
// edit per call, so they are built for size too.
const HEX_ENGINE_OZ_UNITS = new Set([
  'cpp/src/analysis/llvm_demangle_wasm.cpp',
  'cpp/src/analysis/swift_demangle_wasm.cpp',
  'cpp/src/analysis/msvc_demangle_wasm.cpp',
  'cpp/src/semantics/resident_ir.cpp',
  'cpp/src/analysis/mini_arm64_emu.cpp',
  'cpp/src/analysis/deobf_eval_arm64.cpp',
  'cpp/src/analysis/field_access_verifier.cpp',
  'cpp/src/analysis/call_abi_table_wasm.cpp',
  'cpp/src/analysis/til_engine.cpp',
  'cpp/src/analysis/type_arena.cpp',
  'cpp/src/recovery/manual_segment_map.cpp',
  'cpp/src/recovery/custom_abi_spec.cpp',
  'cpp/src/recovery/func_chunk_cfg.cpp',
]);

export function hexEngineUnitOptLevel(rel) {
  if (HEX_ENGINE_OZ_UNITS.has(rel)) return '-Oz';
  if (HEX_ENGINE_OS_SRCS.has(rel)) return '-Os';
  if (/^cpp\/src\/analysis\/auto_(control|operation|fusion|function|tree|xref|rtti|objc|shapes|threshold|threshold_sources|role|tiny|structure|purpose|verify|rank_score)\.cpp$/.test(rel)) return '-Oz';
  return HEX_ENGINE_OZ_SRC.test(rel) ? '-Oz' : '-O3';
}

function sourceOptLevel(source) {
  return hexEngineUnitOptLevel(path.relative(ROOT, source).split(path.sep).join('/'));
}

export function listHexEngineUnits() {
  return [...HEX_ENGINE_CPP_SRCS, ...OPTIONAL_TARGET_SRCS, ...OPTIONAL_RUNTIME_SRCS];
}

// There is no size limit (docs/ARCH_CONSOLIDATION_LEDGER.md §3). Growth is
// reported on the PR that causes it. Never fails the build.
const WASM_GROWTH_WARN_BYTES = 50 * 1024;

export function wasmSizeWarnings({ rawBytes, baselineBytes }) {
  const warnings = [];
  if (baselineBytes === null) {
    warnings.push('hex_engine.wasm growth not checked: committed baseline is unavailable');
  } else if (rawBytes - baselineBytes >= WASM_GROWTH_WARN_BYTES) {
    warnings.push(`hex_engine.wasm grew by ${((rawBytes - baselineBytes) / 1024).toFixed(1)} KiB (${baselineBytes} -> ${rawBytes} bytes) against the committed build`);
  }
  return warnings;
}

// Read the size from Git: the working-tree file may be an earlier local build
// or already removed by an isolated shadow build.
function committedWasmBytes() {
  try {
    const size = Number(execFileSync('git', ['cat-file', '-s', 'HEAD:wasm/hex_engine.wasm'], {
      cwd: ROOT, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'],
    }));
    return Number.isSafeInteger(size) && size > 0 ? size : null;
  } catch {
    return null; // reported by wasmSizeWarnings; source archives have no Git data
  }
}

function buildLegacyCTarget(target, tmpDir) {
  const srcPath = path.join(ROOT, target.src);
  if (!fs.existsSync(srcPath)) return;

  const rawWasm = path.join(tmpDir, `${target.name}.raw.wasm`);
  const optWasm = path.join(ROOT, 'wasm', `${target.name}.wasm`);
  const outJsPath = path.join(ROOT, target.outJs);

  const clangArgs = [
    '--target=wasm32',
    '-O3',
    '-ffreestanding',
    '-nostdlib',
    '-fno-builtin',
    ...(target.simd ? ['-msimd128'] : []),
    '-Wl,--no-entry',
    `-Wl,--initial-memory=${target.initialMemory}`,
    `-Wl,--max-memory=${target.maxMemory}`,
    '-Wl,-z,stack-size=65536',
    '-Wl,--stack-first',
    ...target.exports.map((e) => `-Wl,--export=${e}`),
    '-o',
    rawWasm,
    srcPath,
  ];
  execFileSync(CLANG, clangArgs, { stdio: 'inherit', env: TOOL_ENV });

  fs.mkdirSync(path.dirname(optWasm), { recursive: true });
  execFileSync(
    WASM_OPT,
    ['-O3', ...(target.simd ? ['--enable-simd'] : []), '-o', optWasm, rawWasm],
    { stdio: 'inherit', env: TOOL_ENV },
  );

  const wasmBytes = fs.readFileSync(optWasm);
  const compiledMod = new WebAssembly.Module(wasmBytes);
  const modImports = WebAssembly.Module.imports(compiledMod);
  if (modImports.length !== 0) {
    throw new Error(`${target.name}.wasm must have 0 external imports, found ${modImports.length}: ${JSON.stringify(modImports)}`);
  }
  const b64 = wasmBytes.toString('base64');

  const jsContent = `// Auto-generated by scripts/build-wasm.mjs from ${target.src}. Do not edit manually.
const WASM_BASE64 = ${JSON.stringify(b64)};

function decodeBase64(b64) {
  if (typeof Buffer === 'function') {
    const buf = Buffer.from(b64, 'base64');
    return new Uint8Array(buf.buffer, buf.byteOffset, buf.byteLength);
  }
  const bin = atob(b64);
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i += 1) {
    out[i] = bin.charCodeAt(i);
  }
  return out;
}

let cachedBytes = null;
let cachedModule = null;
let simdSupported = null;

export function isWasmSimdSupported() {
  if (simdSupported !== null) return simdSupported;
  if (typeof WebAssembly !== 'object' || typeof WebAssembly.validate !== 'function') {
    simdSupported = false;
    return false;
  }
  const probe = new Uint8Array([
    0x00, 0x61, 0x73, 0x6d, 0x01, 0x00, 0x00, 0x00,
    0x01, 0x05, 0x01, 0x60, 0x00, 0x01, 0x7b,
    0x03, 0x02, 0x01, 0x00,
    0x0a, 0x16, 0x01, 0x14, 0x00,
    0xfd, 0x0c, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0,
    0x0b,
  ]);
  try {
    simdSupported = WebAssembly.validate(probe);
  } catch {
    simdSupported = false;
  }
  return simdSupported;
}

export function getWasmModule() {
  if (cachedModule) return cachedModule;
  if (typeof WebAssembly !== 'object') return null;
  if (${target.simd ? '!isWasmSimdSupported()' : 'false'}) return null;
  if (!cachedBytes) cachedBytes = decodeBase64(WASM_BASE64);
  cachedModule = new WebAssembly.Module(cachedBytes);
  return cachedModule;
}

export function createWasmInstance() {
  const mod = getWasmModule();
  if (!mod) return null;
  return new WebAssembly.Instance(mod, {});
}
`;

  fs.mkdirSync(path.dirname(outJsPath), { recursive: true });
  fs.writeFileSync(outJsPath, jsContent, 'utf8');
  console.log(`Built ${target.name}: ${wasmBytes.length} bytes -> ${target.outJs}`);
  return true;
}

function buildHexEngineUnified(tmpDir) {
  const srcs = [];
  for (const rel of HEX_ENGINE_CPP_SRCS) {
    const abs = path.join(ROOT, rel);
    if (!fs.existsSync(abs)) {
      throw new Error(`Missing required C++20 source for hex_engine.wasm: ${rel}`);
    }
    srcs.push(abs);
  }
  for (const rel of OPTIONAL_TARGET_SRCS) {
    const abs = path.join(ROOT, rel);
    if (fs.existsSync(abs)) {
      srcs.push(abs);
    }
  }
  // Phase 6b: legacy specialized passes (kPasses[0..11], arm64_general_emit) are retired;
  // only cpp/src/decompiler/passes/arm64_ir_pipeline.cpp is explicitly listed in HEX_ENGINE_CPP_SRCS.
  for (const rel of OPTIONAL_RUNTIME_SRCS) {
    const abs = path.join(ROOT, rel);
    if (fs.existsSync(abs)) {
      srcs.push(abs);
      break;
    }
  }

  // REG-WASM-DEMANGLE-SIZE (wasm-size-opt-levels.test.mjs): the three
  // demanglers use separate stub headers but share the engine size policy.
  // The three -Os objects exceeded 1.6 MiB with LLVM 18. Keep the
  // hot decoder and scanner settings independent of these units.
  const extraObjs = [];
  const llvmDemangleSrc = path.join(ROOT, 'cpp/src/analysis/llvm_demangle_wasm.cpp');
  if (fs.existsSync(llvmDemangleSrc)) {
    const stubInc = path.join(tmpDir, 'llvm-freestanding-inc');
    fs.mkdirSync(path.join(stubInc, 'llvm', 'Demangle'), { recursive: true });
    for (const rel of [
      'algorithm', 'array', 'cassert', 'cctype', 'cstdint', 'cstdio',
      'cstdlib', 'cstring', 'limits', 'new', 'string_view', 'type_traits',
      'utility', 'llvm/Demangle/Demangle.h', 'llvm/Demangle/StringViewExtras.h',
      'llvm/Demangle/Utility.h',
    ]) {
      fs.writeFileSync(path.join(stubInc, rel), '#pragma once\n', 'utf8');
    }
    const demangleObj = path.join(tmpDir, 'llvm_demangle_wasm.o');
    runWasmCompiler(CLANGXX, [
      '--target=wasm32',
      '-std=c++20',
      sourceOptLevel(llvmDemangleSrc),
      '-nostdlib',
      '-fno-exceptions',
      '-fno-rtti',
      '-mbulk-memory',
      '-ffunction-sections',
      '-fdata-sections',
      '-DHEX_UNIFIED_WASM=1',
      ...(fs.existsSync(path.join(ROOT, 'cpp/src/analysis/swift_demangle_wasm.cpp')) ? ['-DHEX_HAS_SWIFT_DEMANGLE=1'] : []),
      ...(fs.existsSync(path.join(ROOT, 'cpp/src/analysis/msvc_demangle_wasm.cpp')) ? ['-DHEX_HAS_MSVC_DEMANGLE=1'] : []),
      `-I${path.join(ROOT, 'cpp/include')}`,
      `-I${stubInc}`,
      '-c',
      '-o',
      demangleObj,
      llvmDemangleSrc,
    ], { stdio: 'inherit', env: TOOL_ENV });
    extraObjs.push(demangleObj);
  }

  // Compile Apple upstream swiftlang/swift Demangling TU with freestanding stub headers.
  const swiftDemangleSrc = path.join(ROOT, 'cpp/src/analysis/swift_demangle_wasm.cpp');
  if (fs.existsSync(swiftDemangleSrc)) {
    const swiftStubInc = path.join(tmpDir, 'swift-freestanding-inc');
    fs.mkdirSync(path.join(swiftStubInc, 'llvm', 'ADT'), { recursive: true });
    fs.mkdirSync(path.join(swiftStubInc, 'llvm', 'Support'), { recursive: true });
    fs.mkdirSync(path.join(swiftStubInc, 'swift', 'Basic'), { recursive: true });
    for (const rel of [
      'algorithm', 'array', 'assert.h', 'cassert', 'cctype', 'cstdint', 'cstdio',
      'cstdlib', 'cstring', 'climits', 'functional', 'limits', 'memory', 'new',
      'optional', 'stdio.h', 'stdlib.h', 'string', 'string_view', 'tuple',
      'type_traits', 'utility', 'vector',
      'llvm/ADT/StringRef.h', 'llvm/Support/Compiler.h',
      'llvm/Support/Alignment.h', 'llvm/Support/ErrorHandling.h',
      'swift/Basic/STLExtras.h',
    ]) {
      fs.writeFileSync(path.join(swiftStubInc, rel), '#pragma once\n', 'utf8');
    }
    fs.writeFileSync(path.join(swiftStubInc, 'inttypes.h'), [
      '#pragma once',
      '#define PRId64 "lld"',
      '#define PRIu64 "llu"',
      '#define PRIx64 "llx"',
      '#define PRId32 "d"',
      '#define PRIu32 "u"',
      '#define PRIx32 "x"',
      '',
    ].join('\n'), 'utf8');
    fs.writeFileSync(path.join(swiftStubInc, 'swift/Basic/InlineBitfield.h'), [
      '#pragma once',
      '#include <cstdint>',
      'namespace swift {',
      'constexpr unsigned bitmax(unsigned a, unsigned b) { return a > b ? a : b; }',
      'constexpr unsigned countBitsUsed(uint64_t arg) { return arg ? (1u + countBitsUsed(arg >> 1)) : 0u; }',
      '}',
      '',
    ].join('\n'), 'utf8');
    fs.writeFileSync(path.join(swiftStubInc, 'swift/Basic/Unreachable.h'), '#pragma once\n#define swift_unreachable(msg) __builtin_unreachable()\n', 'utf8');
    fs.writeFileSync(path.join(swiftStubInc, 'swift/Basic/LLVM.h'), [
      '#pragma once',
      'namespace swift {',
      'using llvm::StringRef;',
      'using llvm::StringLiteral;',
      'using llvm::function_ref;',
      '}',
      '',
    ].join('\n'), 'utf8');

    const swiftObj = path.join(tmpDir, 'swift_demangle_wasm.o');
    runWasmCompiler(CLANGXX, [
      '--target=wasm32',
      '-std=c++20',
      sourceOptLevel(swiftDemangleSrc),
      '-nostdlib',
      '-fno-exceptions',
      '-fno-rtti',
      '-mbulk-memory',
      '-ffunction-sections',
      '-fdata-sections',
      '-DHEX_UNIFIED_WASM=1',
      `-I${path.join(ROOT, 'cpp/include')}`,
      `-I${path.join(ROOT, 'third_party/swift-demangle/include')}`,
      `-I${swiftStubInc}`,
      '-c',
      '-o',
      swiftObj,
      swiftDemangleSrc,
    ], { stdio: 'inherit', env: TOOL_ENV });
    extraObjs.push(swiftObj);
  }


  // Compile LLVM upstream MicrosoftDemangle TU with freestanding stub headers.
  const msvcDemangleSrc = path.join(ROOT, 'cpp/src/analysis/msvc_demangle_wasm.cpp');
  if (fs.existsSync(msvcDemangleSrc)) {
    const msvcStubInc = path.join(tmpDir, 'msvc-freestanding-inc');
    fs.mkdirSync(path.join(msvcStubInc, 'llvm', 'Demangle'), { recursive: true });
    for (const rel of [
      'array', 'cassert', 'cctype', 'cstdint', 'cstdio', 'cstdlib', 'cstring',
      'optional', 'string', 'string_view', 'tuple', 'utility',
      'llvm/Demangle/Demangle.h', 'llvm/Demangle/DemangleConfig.h',
      'llvm/Demangle/StringViewExtras.h', 'llvm/Demangle/Utility.h',
    ]) {
      fs.writeFileSync(path.join(msvcStubInc, rel), '#pragma once\n', 'utf8');
    }
    fs.writeFileSync(path.join(msvcStubInc, 'DemangleConfig.h'), '#pragma once\n', 'utf8');
    fs.writeFileSync(
      path.join(msvcStubInc, 'llvm/Demangle/MicrosoftDemangle.h'),
      `#include "${path.join(ROOT, 'third_party/llvm-demangle/MicrosoftDemangle.h')}"\n`,
      'utf8'
    );
    fs.writeFileSync(
      path.join(msvcStubInc, 'llvm/Demangle/MicrosoftDemangleNodes.h'),
      `#include "${path.join(ROOT, 'third_party/llvm-demangle/MicrosoftDemangleNodes.h')}"\n`,
      'utf8'
    );
    const msvcObj = path.join(tmpDir, 'msvc_demangle_wasm.o');
    runWasmCompiler(CLANGXX, [
      '--target=wasm32',
      '-std=c++20',
      sourceOptLevel(msvcDemangleSrc),
      '-nostdlib',
      '-fno-exceptions',
      '-fno-rtti',
      '-mbulk-memory',
      '-ffunction-sections',
      '-fdata-sections',
      '-DHEX_UNIFIED_WASM=1',
      `-I${path.join(ROOT, 'cpp/include')}`,
      `-I${msvcStubInc}`,
      '-c',
      '-o',
      msvcObj,
      msvcDemangleSrc,
    ], { stdio: 'inherit', env: TOOL_ENV });
    extraObjs.push(msvcObj);
  }

  // Compile Phases 1-3 migration TUs with -Oz and section GC for minimal WASM footprint.
  for (const rel of [
    'cpp/src/analysis/bridge_phase1_wasm.cpp',
    'cpp/src/analysis/call_abi_table_wasm.cpp',
    'cpp/src/decompiler/clean_view_wasm.cpp',
    'cpp/src/decompiler/ida_passes_wasm.cpp',
    'cpp/src/decompiler/ida_structure_wasm.cpp',
    'cpp/src/decompiler/ida_structure_common.cpp',
    'cpp/src/decompiler/ida_structure_sm.cpp',
    'cpp/src/decompiler/ida_structure_loops_a.cpp',
    'cpp/src/decompiler/ida_structure_loops_b.cpp',
  'cpp/src/decompiler/ida_webs_cfg.cpp',
  'cpp/src/decompiler/ida_webs_solve.cpp',
  'cpp/src/decompiler/ida_frame_match.cpp',
  'cpp/src/decompiler/ida_frame_promote.cpp',
  'cpp/src/decompiler/ida_pointers_parse.cpp',
  'cpp/src/decompiler/ida_pointers_analyze.cpp',
  'cpp/src/decompiler/ida_pointers_rewrite.cpp',
  'cpp/src/decompiler/ida_layout_decls.cpp',
  'cpp/src/decompiler/ida_layout_ctrl.cpp',
  'cpp/src/decompiler/ida_style_prep.cpp',
  'cpp/src/decompiler/ida_style_opt.cpp',
  'cpp/src/decompiler/ida_style_post.cpp',
  'cpp/src/decompiler/ida_style_ctrl.cpp',
  'cpp/src/decompiler/ida_style_pipeline.cpp',
    'cpp/src/decompiler/ida_expr_wasm.cpp',
    'cpp/src/decompiler/ida_expr_ast.cpp',
    'cpp/src/decompiler/ida_expr_narrow.cpp',
    'cpp/src/decompiler/ida_expr_tidy.cpp',
    'cpp/src/decompiler/ida_stages_wasm.cpp',
    'cpp/src/decompiler/arm64_ptr_array_pass.cpp',
  ]) {
    const srcAbs = path.join(ROOT, rel);
    if (!fs.existsSync(srcAbs)) continue;
    const objOut = path.join(tmpDir, path.basename(rel, '.cpp') + '.o');
    runWasmCompiler(CLANGXX, [
      '--target=wasm32',
      '-std=c++20',
      '-Oz',
      '-ffreestanding',
      '-nostdlib',
      '-fno-exceptions',
      '-fno-rtti',
      '-mbulk-memory',
      '-ffunction-sections',
      '-fdata-sections',
      '-DHEX_UNIFIED_WASM=1',
      `-I${path.join(ROOT, 'cpp/include')}`,
      `-I${path.join(ROOT, 'cpp/src')}`,
      '-c',
      '-o',
      objOut,
      srcAbs,
    ], { stdio: 'inherit', env: TOOL_ENV });
    extraObjs.push(objOut);
  }

  const rawWasm = path.join(tmpDir, 'hex_engine.raw.wasm');
  const optWasm = path.join(ROOT, 'wasm', 'hex_engine.wasm');
  const outJsPath = path.join(ROOT, 'js/core/hex-engine-wasm.js');

  const compileFlags = [
    '--target=wasm32',
    '-std=c++20',
    '-O3',
    '-ffreestanding',
    '-nostdlib',
    '-fno-exceptions',
    '-fno-rtti',
    '-mbulk-memory',
    '-DHEX_UNIFIED_WASM=1',
    `-I${path.join(ROOT, 'cpp/include')}`,
    `-I${path.join(ROOT, 'cpp/src')}`,
  ];
  const linkFlags = [
    '-Wl,--no-entry',
    '-Wl,--stack-first',
    '-Wl,-z,stack-size=1048576',
    `-Wl,--max-memory=${HEX_ENGINE_MAX_MEMORY_BYTES}`,
    '-o',
    rawWasm,
    '-Wl,--gc-sections',
  ];
  const split = TOOL_ENV.HEX_CI_CCACHE === '1' && TOOL_ENV.HEX_CI_SPLIT_WASM === '1';
  // Explicit objects keep link order identical in split and combined modes.
  const inputs = srcs.map((source, index) => {
    const level = sourceOptLevel(source);
    if (!split && level === '-O3') return source;
    const flags = compileFlags.map(flag => flag === '-O3' ? level : flag);
    const object = path.join(tmpDir, `hex-unified-${index}.o`);
    runWasmCompiler(CLANGXX, [...flags, '-c', source, '-o', object], { stdio: 'inherit', env: TOOL_ENV });
    return object;
  });
  execFileSync(CLANGXX, [...compileFlags, ...linkFlags, ...inputs, ...extraObjs], {
    stdio: 'inherit', env: TOOL_ENV,
  });

  fs.mkdirSync(path.dirname(optWasm), { recursive: true });
  execFileSync(
    WASM_OPT,
    ['-O3', '--enable-bulk-memory', '-o', optWasm, rawWasm],
    { stdio: 'inherit', env: TOOL_ENV },
  );

  const wasmBytes = fs.readFileSync(optWasm);
  const compiledMod = new WebAssembly.Module(wasmBytes);
  const modImports = WebAssembly.Module.imports(compiledMod);
  if (modImports.length !== 0) {
    throw new Error(`hex_engine.wasm must have 0 external imports, found ${modImports.length}: ${JSON.stringify(modImports)}`);
  }
  const gzipBytes = gzipSync(wasmBytes, { level: 9 }).length;
  for (const message of wasmSizeWarnings({
    rawBytes: wasmBytes.length,
    baselineBytes: committedWasmBytes(),
  })) console.warn(`::warning::${message}`);
  console.log(`hex_engine.wasm size: raw=${wasmBytes.length} B (${(wasmBytes.length/1024).toFixed(1)} KiB), gzip=${gzipBytes} B (${(gzipBytes/1024).toFixed(1)} KiB)`);
  const b64 = wasmBytes.toString('base64');

  const jsContent = renderHexEngineLoader(b64, compiledMod);
  fs.mkdirSync(path.dirname(outJsPath), { recursive: true });
  fs.writeFileSync(outJsPath, jsContent, 'utf8');
  console.log(`Built hex_engine.wasm: ${wasmBytes.length} bytes (${srcs.length} C++20 units) -> js/core/hex-engine-wasm.js`);
}

export function renderHexEngineLoader(b64, compiledMod = new WebAssembly.Module(Buffer.from(b64, 'base64'))) {
  // REG-WASM-PROFILE: report the linked minimum before the engine allocates any arenas.
  const initialMemoryBytes = new WebAssembly.Instance(compiledMod).exports.memory.buffer.byteLength;
  return `// Auto-generated by scripts/build-wasm.mjs (C++20 unified hex_engine.wasm). Do not edit manually.
import { declaredEngineMemoryBytes, registerEngineLayout, streamedEngineLayout, getWasmCallTotal, probeWasmBulkMemory, recordFallback, registerWasmTrapObserver, retireEngine } from './wasm-telemetry.js';

export const HEX_ENGINE_INITIAL_MEMORY_BYTES = ${initialMemoryBytes};
export const HEX_ENGINE_WASM_BASE64 = ${JSON.stringify(b64)};

function decodeBase64(b64) {
  if (!b64) return null;
  if (typeof Uint8Array.fromBase64 === 'function') {
    return Uint8Array.fromBase64(b64);
  }
  if (typeof Buffer === 'function') {
    const buf = Buffer.from(b64, 'base64');
    return new Uint8Array(buf.buffer, buf.byteOffset, buf.byteLength);
  }
  const bin = atob(b64);
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i += 1) {
    out[i] = bin.charCodeAt(i);
  }
  return out;
}

function normalizeWasmBytes(value) {
  if (!value) return null;
  if (value instanceof Uint8Array) return value.byteLength > 0 ? value : null;
  if (value instanceof ArrayBuffer) return value.byteLength > 0 ? new Uint8Array(value) : null;
  if (ArrayBuffer.isView(value) && value.byteLength > 0) {
    return new Uint8Array(value.buffer, value.byteOffset, value.byteLength);
  }
  return null;
}

function readInjectedWasmModule() {
  if (typeof WebAssembly !== 'object' || WebAssembly === null || typeof WebAssembly.Module !== 'function') {
    return null;
  }
  const mod = typeof globalThis === 'object' && globalThis !== null ? globalThis.__HEX_ENGINE_WASM_MODULE__ : null;
  return mod instanceof WebAssembly.Module ? mod : null;
}

function readInjectedWasmBytes() {
  const raw = typeof globalThis === 'object' && globalThis !== null ? globalThis.__HEX_ENGINE_WASM_BYTES__ : null;
  return normalizeWasmBytes(raw);
}

function isJsEngineForced() {
  const norm = (v) => (v == null ? '' : String(v).trim().toLowerCase());
  const raw = (typeof globalThis === 'object' && globalThis !== null
    ? (globalThis.HEX_ENGINE ?? globalThis.__HEX_ENGINE_MODE__)
    : null)
    ?? (typeof process === 'object' && process !== null && process.env
      ? process.env.HEX_ENGINE
      : null);
  return norm(raw) === 'js';
}

function formatInitError(err) {
  if (!err) return { name: 'Error', message: 'WASM initialization failed.' };
  return {
    name: typeof err.name === 'string' && err.name ? err.name : 'Error',
    message: typeof err.message === 'string' && err.message ? err.message : String(err),
  };
}

// Matches HEX_ENGINE_ABI_VERSION in cpp/src/engine_runtime.hpp.
const EXPECTED_HEX_ENGINE_ABI_VERSION = 0x00010000;

function finalizeExports(inst) {
  const ex = inst?.exports;
  if (!(ex?.memory instanceof WebAssembly.Memory)) {
    throw new Error('WASM module missing WebAssembly.Memory export');
  }
  if (typeof ex.hex_engine_version !== 'function') {
    throw new Error('WASM module missing hex_engine_version export');
  }
  const version = ex.hex_engine_version();
  if (version !== EXPECTED_HEX_ENGINE_ABI_VERSION) {
    throw new Error('WASM ABI version mismatch: ' + version);
  }
  if (typeof ex.hex_engine_init === 'function') {
    const rc = ex.hex_engine_init();
    if (rc !== 0) throw new Error('hex_engine_init failed with status ' + rc);
  } else if (typeof ex.hex_runtime_init === 'function') {
    const rc = ex.hex_runtime_init();
    if (rc !== undefined && rc !== 0) throw new Error('hex_runtime_init failed with status ' + rc);
  } else {
    throw new Error('WASM module missing hex_engine_init export');
  }
  return ex;
}

let cachedBytes = null;
let cachedModule = null;
let cachedExports = null;
let cachedInitFailed = false;
let cachedSource = null;
let lastInitError = null;
let initPromise = null;
let preloadPromise = null;
let bulkMemorySupported = null;
let initGeneration = 0;
let recoveryGeneration = 0;
const moduleInitialBytes = new WeakMap();

// #10308: a module object cannot reveal its declared minimum through the
// JS API. Use only evidence captured from the same compiled bytes/response.
export function getHexEngineInitialMemoryBytes() {
  const mod = cachedModule || readInjectedWasmModule() || recoveryInput?.module;
  if (mod) return moduleInitialBytes.get(mod) ?? null;
  // #10308 (REG-WASM-LAYOUT): userscript workers strip inline bytes.
  // Until an injection is verified, they have no package to describe.
  return !HEX_ENGINE_WASM_BASE64 || readInjectedWasmBytes() ? null : HEX_ENGINE_INITIAL_MEMORY_BYTES;
}
registerEngineLayout(getHexEngineInitialMemoryBytes);
let probingBulkMemory = false;

// REG-WASM-TRAP-RECOVERY: a trap drops the instance, never the compiled module:
// rebuilding the 4 MB engine took 3-14 ms per trap in Node, a fresh instance of
// the kept module about 0.5 ms. Only a trap that follows no successful WASM call
// since the previous one uses up the budget, so an input that always traps ends
// in an explicit failed status, while rare traps in a long analysis recover.
// Test: tests/wasm-trap-recovery.test.mjs.
const MAX_TRAPS_WITHOUT_PROGRESS = 8;
let recoveryInput = null;
let trapsWithoutProgress = 0;
let callsAtLastTrap = -1;

function resolveWasmInput() {
  const module = readInjectedWasmModule();
  if (module) return { module, source: 'injected-module' };
  if (recoveryInput) return recoveryInput;
  const bytes = readInjectedWasmBytes();
  if (bytes) return { bytes, source: 'injected-bytes' };
  if (!cachedBytes) cachedBytes = decodeBase64(HEX_ENGINE_WASM_BASE64);
  return { bytes: cachedBytes, source: 'inline-base64' };
}

// Only publish a fully initialized engine. A synchronous caller can win while
// compile, instantiate or fetch is pending; do not replace its memory or status.
function publishEngine(gen, module, inst, source, initialBytes = null) {
  if (gen !== initGeneration) return null;
  if (cachedExports !== null) return cachedExports;
  let ex;
  try {
    ex = finalizeExports(inst);
  } catch (error) {
    retireEngine(inst?.exports);
    throw error;
  }
  if (gen !== initGeneration) return null;
  if (cachedExports !== null) return cachedExports;
  if (initialBytes !== null) moduleInitialBytes.set(module, initialBytes);
  cachedModule = module;
  cachedSource = source;
  cachedExports = ex;
  cachedBytes = null;
  recoveryInput = null;
  cachedInitFailed = false;
  lastInitError = null;
  return ex;
}

// REG-WASM-INIT (tests/audit-9993-loader.test.mjs): an ABI rejection
// or failed probe needs a diagnostic even on the sync path. A trap in
// an unpublished candidate must never invalidate a successful winner.
function failEngineInit(gen, err, reason = 'loader_failed') {
  if (gen !== initGeneration) return null;
  if (cachedExports !== null) return cachedExports;
  cachedBytes = null;
  cachedInitFailed = true;
  lastInitError = formatInitError(err);
  recordFallback('hex_engine_init:' + reason, { isWasmTrap: false });
  return null;
}

// REG-WASM-PROBE-REENTRY (tests/wasm-loader-dedup-and-async.test.mjs):
// validate may read status or recover before throwing. A nested status
// read must not probe again, and an obsolete result must not be cached.
export function isWasmBulkMemorySupported() {
  if (bulkMemorySupported !== null) return bulkMemorySupported;
  if (probingBulkMemory) return false;
  const gen = initGeneration;
  probingBulkMemory = true;
  try {
    const supported = probeWasmBulkMemory();
    if (gen !== initGeneration) return false;
    bulkMemorySupported = supported;
  } catch (error) {
    if (gen !== initGeneration) return false;
    bulkMemorySupported = false;
    failEngineInit(gen, error, 'bulk_memory_unsupported');
  } finally {
    probingBulkMemory = false;
  }
  return bulkMemorySupported;
}

// REG-WASM-RECOVERY-EVENT (tests/wasm-loader-dedup-and-async.test.mjs):
// direct recovery during fetch must fence bridge callbacks as well.
export function getHexEngineRecoveryGeneration() {
  return recoveryGeneration;
}

export function getHexEngineWasmModule() {
  return cachedModule;
}

export function getHexEngineLastError() {
  return lastInitError ? { ...lastInitError } : null;
}

export function getHexEngineStatus() {
  const supported = isWasmBulkMemorySupported();
  return {
    ready: cachedExports !== null,
    failed: cachedInitFailed,
    bulkMemorySupported: supported,
    source: cachedSource,
    error: lastInitError ? { ...lastInitError } : null,
  };
}

export function getHexEngineExports(opts = null) {
  const forced = opts && opts._engine != null ? String(opts._engine).trim().toLowerCase() : null;
  if (forced === 'js' || (forced !== 'wasm' && forced !== 'auto' && isJsEngineForced())) return null;
  if (!isWasmBulkMemorySupported()) return null;
  if (cachedExports !== null) return cachedExports;
  if (cachedInitFailed) return null;
  if (typeof WebAssembly !== 'object' || WebAssembly === null) return failEngineInit(initGeneration, new Error('WebAssembly unavailable'));
  const gen = initGeneration;
  try {
    const input = resolveWasmInput();
    if (!input.module && !input.bytes) throw new Error('WASM module and bytes unavailable');
    const initialBytes = input.bytes ? declaredEngineMemoryBytes(input.bytes) : null;
    const mod = input.module || new WebAssembly.Module(input.bytes);
    return publishEngine(gen, mod, new WebAssembly.Instance(mod, {}), input.source, initialBytes);
  } catch (err) {
    return failEngineInit(gen, err);
  }
}

async function instantiateHexEngineFallback(gen) {
  if (gen !== initGeneration) return null;
  if (cachedExports !== null) return cachedExports;
  try {
    const input = resolveWasmInput();
    if (!input.module && !input.bytes) throw new Error('WASM module and bytes unavailable');
    const initialBytes = input.bytes ? declaredEngineMemoryBytes(input.bytes) : null;
    const mod = input.module || await WebAssembly.compile(input.bytes);
    if (gen !== initGeneration) return null;
    if (cachedExports !== null) return cachedExports;
    const inst = await WebAssembly.instantiate(mod, {});
    return publishEngine(gen, mod, inst, input.source, initialBytes);
  } catch (err) {
    return failEngineInit(gen, err);
  }
}

export async function initHexEngineWasmAsync(opts = null) {
  const forced = opts && opts._engine != null ? String(opts._engine).trim().toLowerCase() : null;
  if (forced === 'js' || (forced !== 'wasm' && forced !== 'auto' && isJsEngineForced())) return null;
  if (!isWasmBulkMemorySupported()) return null;
  if (cachedExports !== null) return cachedExports;
  if (trapsWithoutProgress >= MAX_TRAPS_WITHOUT_PROGRESS) return null;
  if (typeof WebAssembly !== 'object' || WebAssembly === null) return failEngineInit(initGeneration, new Error('WebAssembly unavailable'));
  // REG-WASM-QUEUED-READY (tests/wasm-loader-dedup-and-async.test.mjs):
  // after a bad embedded compile and two queued preloads, Swift and
  // HexSig must wait for the stream, even while that compile is pending.
  if (preloadPromise) return preloadPromise;
  if (initPromise) return initPromise;

  const gen = initGeneration;
  initPromise = (async () => {
    try {
      return await instantiateHexEngineFallback(gen);
    } finally {
      if (gen === initGeneration) {
        initPromise = null;
      }
    }
  })();
  return initPromise;
}

export async function preloadHexEngineWasm(url = './wasm/hex_engine.wasm', opts = null) {
  const forced = opts && opts._engine != null ? String(opts._engine).trim().toLowerCase() : null;
  if (forced === 'js' || (forced !== 'wasm' && forced !== 'auto' && isJsEngineForced())) return null;
  if (!isWasmBulkMemorySupported()) return null;
  if (cachedExports !== null) return cachedExports;
  if (trapsWithoutProgress >= MAX_TRAPS_WITHOUT_PROGRESS) return null;
  if (typeof WebAssembly !== 'object' || WebAssembly === null) return failEngineInit(initGeneration, new Error('WebAssembly unavailable'));

  const canStream = typeof fetch === 'function' &&
    typeof WebAssembly.instantiateStreaming === 'function' &&
    typeof location === 'object' && location !== null &&
    (location.protocol === 'http:' || location.protocol === 'https:');

  if (!canStream || recoveryInput) {
    return initHexEngineWasmAsync(opts);
  }

  const gen = initGeneration;
  // REG-WASM-DIRECT-FIRST (tests/wasm-loader-dedup-and-async.test.mjs):
  // malformed embedded bytes may already be compiling. If that direct
  // attempt fails, let one waiter fetch the valid URL. Concurrent preloads
  // share that stream, and a recovery while waiting cancels the old URL.
  if (preloadPromise) return preloadPromise;
  // REG-WASM-QUEUED-READY: publish the pending preload before waiting
  // for the direct attempt. Its cleanup only owns initPromise.
  preloadPromise = (async () => {
    try {
      if (initPromise) {
        await initPromise;
        if (gen !== initGeneration || trapsWithoutProgress >= MAX_TRAPS_WITHOUT_PROGRESS) return null;
        if (cachedExports !== null) return cachedExports;
      }
      try {
        const resp = await fetch(url);
        if (gen !== initGeneration) return null;
        if (cachedExports !== null) return cachedExports;
        if (!resp || !resp.ok) throw new Error(\`HTTP \${resp ? resp.status : 'error'}\`);
        const layout = streamedEngineLayout(resp);
        const result = await WebAssembly.instantiateStreaming(resp, {});
        const ex = publishEngine(gen, result.module, result.instance, 'streaming-fetch');
        if (ex && cachedModule === result.module) void layout.then(value => {
          if (value !== null) moduleInitialBytes.set(result.module, value);
        });
        return ex;
      } catch (error) {
        if (gen !== initGeneration) return null;
        if (cachedExports !== null) return cachedExports;
        recordFallback('hex_engine_init:stream_failed', { isWasmTrap: false });
        // Keep the current flight until fallback has completed. Preserve
        // both causes on failure, and clear the error on successful publish.
        const fallback = await instantiateHexEngineFallback(gen);
        if (!fallback && gen === initGeneration && lastInitError) {
          lastInitError.streamError = formatInitError(error);
        }
        return fallback;
      }
    } finally {
      if (gen === initGeneration) preloadPromise = null;
    }
  })();
  return preloadPromise;
}

// Callers report one trap twice (directly and through telemetry); only the call
// that finds a live instance counts it.
export function invalidateHexEngineInstanceOnTrap() {
  const trapped = cachedExports !== null;
  if (trapped) {
    // REG-WASM-RETIRED (tests/wasm-trap-recovery.test.mjs): direct
    // invalidation must fence a held broker before dropping the cache.
    retireEngine(cachedExports);
    recoveryInput = { module: cachedModule, source: cachedSource };
    const calls = getWasmCallTotal();
    trapsWithoutProgress = calls === callsAtLastTrap ? trapsWithoutProgress + 1 : 1;
    callsAtLastTrap = calls;
  }
  initGeneration += 1;
  cachedBytes = null;
  cachedSource = null;
  lastInitError = null;
  cachedModule = null;
  cachedExports = null;
  cachedInitFailed = false;
  preloadPromise = null;
  initPromise = null;
  if (trapsWithoutProgress >= MAX_TRAPS_WITHOUT_PROGRESS) {
    cachedInitFailed = true;
    lastInitError = {
      name: 'WasmTrapRecoveryExhausted',
      message: 'WASM engine trapped ' + trapsWithoutProgress + ' times without a successful call.',
    };
    if (trapped) recordFallback('hex_engine:trap_recovery_exhausted', { isWasmTrap: false });
  }
}
// REG-WASM-PRIVATE (tests/wasm-trap-recovery.test.mjs): an injected
// scanner may use another instance of this module. Compare memory so
// wrappers over our exports still invalidate their actual owner.
registerWasmTrapObserver(invalidateHexEngineInstanceOnTrap, () => cachedExports);

// Explicit retry: drops the instance and restores the full trap budget.
export function recoverHexEngineAfterTrap() {
  ++recoveryGeneration;
  invalidateHexEngineInstanceOnTrap();
  trapsWithoutProgress = 0;
  bulkMemorySupported = null;
  cachedInitFailed = false;
  lastInitError = null;
}

export function resetHexEngineForTest() {
  recoverHexEngineAfterTrap();
  recoveryInput = null;
}
`;
}

function verifyFrozenToolchainVersions() {
  const checks = [
    ['HEX_WASM_EXPECT_CLANG_VERSION', CLANGXX, 'clang++'],
    ['HEX_WASM_EXPECT_WASM_LD_VERSION', WASM_LD, 'wasm-ld'],
    ['HEX_WASM_EXPECT_WASM_OPT_VERSION', WASM_OPT, 'wasm-opt'],
  ];
  for (const [envKey, toolBin, label] of checks) {
    const expected = process.env[envKey];
    if (!expected) continue;
    const actual = execFileSync(toolBin, ['--version'], { env: TOOL_ENV, encoding: 'utf8' })
      .split(/\r?\n/, 1)[0]
      .trim();
    if (actual !== expected) {
      throw new Error(`${label} version mismatch: expected "${expected}", got "${actual}" (${envKey})`);
    }
  }
}

if (import.meta.main) {
  verifyFrozenToolchainVersions();

  const tmpDir = path.join(ROOT, '.wasm-build-tmp');
  const inventoryPath=process.env.HEX_CI_WASM_INVENTORY;
  if(inventoryPath){
    if(!path.isAbsolute(inventoryPath))throw Error('inventory path must be absolute');
    if(fs.existsSync(inventoryPath))throw Error('inventory output already exists');
  }
  // #10194 CLI-R10-001: lock before clearing shared outputs. An overlapping
  // build cannot remove the owner's scratch files (tests/ci/issue-10194-build-audit.test.mjs).
  try {
    fs.mkdirSync(tmpDir);
  } catch (error) {
    // #10196: never remove a concurrent builder's scratch directory.
    if (error.code === 'EEXIST') {
      console.error('Check for a running WASM build. Only if none is active, remove the stale directory and retry:', tmpDir);
    }
    throw error;
  }
  try {
    if (inventoryPath) prepareWasmOutputs(ROOT);
    const built=[];
    for (const target of LEGACY_C_TARGETS) {
      if(buildLegacyCTarget(target, tmpDir))built.push(target.name);
    }
    buildHexEngineUnified(tmpDir);
    built.push('hex-engine');
    if(inventoryPath)fs.writeFileSync(inventoryPath,JSON.stringify(createWasmInventory(ROOT,built),null,2)+'\n',{flag:'wx'});
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
}
