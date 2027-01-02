import test from 'node:test';
import assert from 'node:assert/strict';
import { assertFixtureC } from '../tools/decompiler/quality/fixture-c-oracle.mjs';
import fs from 'node:fs';
import path from 'node:path';
import { execFileSync, spawnSync } from 'node:child_process';
import { wasmDecompileArm64Function } from '../js/core/hex-engine-bridge.js';
import { fileURLToPath } from 'node:url';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const REPO_ROOT = path.resolve(__dirname, '..');

function readRepoFile(relPath) {
  return fs.readFileSync(path.join(REPO_ROOT, relPath), 'utf8');
}

function hasGpp() {
  const res = spawnSync('g++', ['--version'], { stdio: 'ignore' });
  return res.status === 0;
}

test('Lane 6 source contracts: bit flags, no dead_inst, no local_buf disguise', () => {
  const regionHpp = readRepoFile('cpp/include/hex_region_decomp.hpp');
  assert.match(regionHpp, /HEX_STACK_ACCESS_FLAG_RETURNED_ADDR\s*=\s*1u\s*<<\s*3/);
  assert.match(regionHpp, /HEX_STACK_ACCESS_FLAG_DYNAMIC_SP\s*=\s*1u\s*<<\s*4/);
  assert.match(regionHpp, /HEX_STACK_WEB_FLAG_BYREF_SCALAR\s*=\s*1u\s*<<\s*6/);
  assert.match(regionHpp, /HEX_STACK_WEB_FLAG_STRUCT_LOCAL\s*=\s*1u\s*<<\s*9/);
  assert.match(regionHpp, /HEX_STACK_WEB_FLAG_INIT_STORE\s*=\s*1u\s*<<\s*13/);

  const frameHelpers = readRepoFile('cpp/src/decompiler/passes/arm64_frame_helpers.hpp');
  assert.match(frameHelpers, /inline bool is_dynamic_sp_mutation\(uint32_t w\) noexcept/);
  assert.match(frameHelpers, /format_aligned_struct_local_decl/);

  const cEmitter = readRepoFile('cpp/src/decompiler/c_emitter.cpp');
  assert.match(cEmitter, /bool\s+has_call;/);
  assert.match(cEmitter, /!has_call\s*&&\s*inst\.op\s*==\s*CEMIT_IR_CONST/);
  // Must NOT contain W5 unguarded dead_inst sweep
  assert.doesNotMatch(cEmitter, /\bdead_inst\b/);

  // #9903 retired the individual frame and memory emitters. Exercise their
  // replacements through the unified WASM entry point below.
  const frame = readRepoFile('cpp/src/decompiler/ir/ir_frame_display.cpp');
  assert.doesNotMatch(frame, /\blocal_buf\b/);
  assert.match(frame, /struct stack_frame/);
  assert.match(frame, /local_/);

  const uca = readRepoFile('cpp/src/decompiler/user_context_apply.cpp');
  assert.match(uca, /struct LocalArrayBindings/);
  assert.match(uca, /resolve_local_array_access/);
});

test('Lane 6 unified ARM64 IR preserves multicall frame and load widths', () => {
  const words = [
    0xa9bc7bfd, 0x910003fd, 0x52800060, 0x52800081, 0x97ffffd4, 0xb9000be0,
    0x52800140, 0x97ffffd5, 0xb9400be1, 0x0b010000, 0xb9000fe0, 0x97ffffda,
    0x52800c80, 0xb90033e0, 0x52800060, 0xb90037e0, 0x910043e0, 0x528000e1,
    0x97ffffda, 0xb9400fe0, 0xa8c47bfd, 0xd65f03c0, 0xd503201f,
  ];
  const decompile = (input, emitFlags = 0) => wasmDecompileArm64Function({
    words: input, emitFlags, funcName: 'demo', baseAddr: 0x1000004e0n,
  }).pseudocode;
  const text = decompile(words);
  assert.equal(decompile(words, 1), text, 'JS_PARITY is a no-op on ARM64');
  assert.doesNotMatch(text, /__hex_stack_frame|\blocal_buf\b/);
  assert.match(text, /struct stack_frame \{[\s\S]*uint8_t local_30\[32\];/);
  assert.match(text, /sub_100000440\(3, 4\);[\s\S]*sub_100000450\(10\);[\s\S]*sub_100000474\(v8, v7\);/);
  // Word spills at [sp+8] and [sp+12] overlap the saved X30 slot.
  // Check both byte offsets and the reload after the intervening calls.
  assert.match(text, /\*\(uint32_t\*\)&frame\.saved_x30 = v3;\s+v5 = sub_100000450\(10\);\s+v7 = \*\(uint32_t\*\)&frame\.saved_x30;/);
  assert.match(text, /v8 = v5 \+ v7;\s+\*\(uint32_t\*\)\(\(uint8_t\*\)&frame\.saved_x30 \+ 4\) = v8;/);
  assert.match(text, /sub_100000490\(frame\.local_30, 7\);\s+return \*\(uint32_t\*\)\(\(uint8_t\*\)&frame\.saved_x30 \+ 4\);/);
  assert.match(text, /frame\.local_10 = 100;\s+frame\.local_c = 3;\s+sub_100000490\(frame\.local_30, 7\);/);
  assert.match(decompile([0xb9400000, 0xd65f03c0]), /demo\(uint32_t\* a1\)\s*\{\s*return \*a1;/);
  const load64 = decompile([0xf9400000, 0xd65f03c0]);
  assert.match(load64, /typedef uint64_t __attribute__\(\(aligned\(1\), may_alias\)\) __hex_alias_u64;/);
  assert.match(load64, /demo\(uint64_t\* a1\)\s*\{\s*return \*\(__hex_alias_u64\*\)a1;/);
  assertFixtureC(load64, `
int main(int argc, char **argv) {
  (void)argv;
  uint64_t values[] = {0, 1, UINT64_MAX, 0x8000000000000000ULL, 0x1234567890abcdefULL}, saved[5];
  memcpy(saved, values, sizeof saved);
  for (unsigned i = 0; i < 5; ++i)
    if ((uint64_t)demo(&values[i]) != (saved[i] ^ (argc > 1 ? 1u : 0u))) return 1;
  return memcmp(saved, values, sizeof saved) != 0;
}`, 'plain 64-bit load');

  // The IR printer retains the sign correction before the arithmetic shift.
  const div = decompile([0x0b407c00, 0x13017c00, 0xd65f03c0]);
  assert.match(div, /return \(uint32_t\)\(\(int32_t\)\(a1 \+ \(a1 >> 31\)\) >> 1\);/);
  assert.doesNotMatch(div, /return a1 \/ 2;/);
});

test('Lane 6 native C++20 functional regressions (stack_web, c_emitter, user_context)', { skip: !hasGpp() }, () => {
  const buildDir = fs.mkdtempSync(path.join(REPO_ROOT, '.tmp-w-port-test-'));
  const cppPath = path.join(buildDir, 'test_lane6.cpp');
  const binPath = path.join(buildDir, 'test_lane6');

  const cppSource = String.raw`
#include <cassert>
#include <cstdint>
#include <cstdio>
#include <cstring>
#include <string>

#include "hex_region_decomp.hpp"
#include "decompiler/c_emitter.hpp"
#include "decompiler/user_context.hpp"
#include "decompiler/user_context_apply.hpp"

extern "C" int32_t hex_stack_web_split(
    const HexStackAccessIn* accesses,
    uint32_t access_count,
    HexStackWebEntry* out_webs,
    uint32_t out_cap,
    uint32_t* out_web_count,
    uint32_t* out_access_web_indices);

static void test_stack_web_escape_guards() {
  HexStackAccessIn acc[3] = {};
  acc[0] = {0u, 0x10, HEX_STACK_ACCESS_ADDR_OF, 0u, 0u, 0u, HEX_STACK_ACCESS_FLAG_RETURNED_ADDR};
  acc[1] = {1u, 0x18, HEX_STACK_ACCESS_STORE, 4u, 0u, 0u, HEX_STACK_ACCESS_FLAG_NONE};
  acc[2] = {2u, 0x20, HEX_STACK_ACCESS_LOAD, 4u, 0u, 0u, HEX_STACK_ACCESS_FLAG_NONE};

  HexStackWebEntry webs[8] = {};
  uint32_t web_count = 0u;
  uint32_t idx_map[3] = {};
  const int32_t rc = hex_stack_web_split(acc, 3u, webs, 8u, &web_count, idx_map);
  assert(rc == 0);
  assert(web_count >= 1u);
  assert((webs[0].flags & HEX_STACK_WEB_FLAG_ESCAPED) != 0u);
  assert((webs[0].flags & HEX_STACK_WEB_FLAG_ARRAY_BUFFER) != 0u);
  assert(idx_map[0] == idx_map[1] && idx_map[1] == idx_map[2]);
}

static void test_c_emitter_preserves_zero_use_const_with_call() {
  const uint32_t block_inst_off[2] = {0u, 3u};
  const uint64_t block_addr[1] = {0x1000ULL};
  const uint32_t succ_off[2] = {0u, 0u};

  CEmitInst insts[3] = {};
  insts[0] = {CEMIT_IR_CONST, 0u, 64u, 10u, CEMIT_IR_NO_VAL, CEMIT_IR_NO_VAL, CEMIT_IR_NO_VAL, 42ULL, 0x1000ULL};
  insts[1] = {CEMIT_IR_CALL, 0u, 64u, CEMIT_IR_NO_VAL, CEMIT_IR_NO_VAL, CEMIT_IR_NO_VAL, CEMIT_IR_NO_VAL, 0x2000ULL, 0x1004ULL};
  insts[2] = {CEMIT_IR_RET, 0u, 0u, CEMIT_IR_NO_VAL, CEMIT_IR_NO_VAL, CEMIT_IR_NO_VAL, CEMIT_IR_NO_VAL, 0ULL, 0x1008ULL};

  CEmitFunctionView view{};
  view.func_name = "caller_fn";
  view.func_name_len = 9u;
  view.entry_va = 0x1000ULL;
  view.num_blocks = 1u;
  view.entry_block = 0u;
  view.block_inst_off = block_inst_off;
  view.block_addr = block_addr;
  view.insts = insts;
  view.num_insts = 3u;
  view.succ_off = succ_off;

  assert(hex_decomp_emit_c_ex(&view, 65536u, 0u) == HEX_OK);
  const char* out = hex_decomp_get_text_ptr();
  assert(out != nullptr);
  assert(std::strstr(out, "42") != nullptr);
}

static void test_user_context_local_array_subscript() {
  static hex::decompiler::UserDecompileContext ctx{};
  ctx.reset();
  assert(ctx.add_var_type("a1", 2u, "int32_t *", 9u) == HEX_OK);

  const char* input =
      "uint64 fn(uint64 a1, uint64 a2)\n"
      "{\n"
      "    return *(uint32 *)((uintptr_t)a1 + a2 * 4);\n"
      "}\n";
  char out_buf[4096] = {};
  uint32_t out_len = 0u;
  const HexStatus st = hex::decompiler::apply_user_context_to_text(
      ctx, input, static_cast<uint32_t>(std::strlen(input)),
      nullptr, 0u, out_buf, sizeof(out_buf), &out_len);
  assert(st == HEX_OK);
  assert(std::strstr(out_buf, "a1[a2]") != nullptr);
}

int main() {
  test_stack_web_escape_guards();
  test_c_emitter_preserves_zero_use_const_with_call();
  test_user_context_local_array_subscript();
  std::printf("Lane 6 w-port native regressions: ALL PASS\n");
  return 0;
}
`;

  try {
    fs.writeFileSync(cppPath, cppSource, 'utf8');
    execFileSync('g++', [
      '-std=c++20',
      '-O2',
      '-Wall',
      '-Wextra',
      `-I${path.join(REPO_ROOT, 'cpp/include')}`,
      `-I${path.join(REPO_ROOT, 'cpp/src')}`,
      cppPath,
      path.join(REPO_ROOT, 'cpp/src/decompiler/stack_web.cpp'),
      path.join(REPO_ROOT, 'cpp/src/decompiler/c_emitter.cpp'),
      path.join(REPO_ROOT, 'cpp/src/cfg/cfg_engine.cpp'),
      path.join(REPO_ROOT, 'cpp/src/cfg/loop_engine.cpp'),
      path.join(REPO_ROOT, 'cpp/src/decompiler/user_context.cpp'),
      path.join(REPO_ROOT, 'cpp/src/decompiler/user_context_apply.cpp'),
      '-o',
      binPath,
    ], { stdio: 'inherit' });

    const out = execFileSync(binPath, [], { encoding: 'utf8' });
    assert.match(out, /ALL PASS/);
  } finally {
    fs.rmSync(buildDir, { recursive: true, force: true });
  }
});
