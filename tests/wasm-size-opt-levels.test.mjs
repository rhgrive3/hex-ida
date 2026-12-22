// REG-WASM-SIZE-HEADROOM: hex_engine.wasm reached 98.1% of its 4 MiB cap because
// per-function decompiler units were compiled at -O3 (PR #10016, #10101).
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import * as build from '../scripts/build-wasm.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const level = (rel) => build.hexEngineUnitOptLevel(rel);

test('every decompiler and ABI unit is size-optimised', () => {
  const units = build.listHexEngineUnits();
  const cold = units.filter((rel) => /^cpp\/src\/(decompiler|abi)\//.test(rel));
  assert.ok(cold.length >= 25, `unexpected unit inventory: ${cold.length}`);
  for (const rel of cold) assert.notEqual(level(rel), '-O3', rel);
  assert.equal(level('cpp/src/targets/x86_64_decomp.cpp'), '-Oz');
  assert.equal(level('cpp/src/targets/x86_64_semantic_emit.cpp'), '-Oz');
});

test('units dominating decompile time are not reduced to -Oz', () => {
  for (const name of ['ir_ssa', 'ir_c_backend', 'c_printer']) {
    const rel = `cpp/src/decompiler/ir/${name}.cpp`;
    assert.ok(fs.existsSync(path.join(ROOT, rel)), `stale exception: ${rel}`);
    assert.ok(build.listHexEngineUnits().includes(rel), `exception is not a unit: ${rel}`);
    assert.equal(level(rel), '-Os', rel);
  }
});

test('whole-binary hot paths keep -O3 (negative control)', () => {
  for (const rel of [
    'cpp/src/targets/arm64_decode.cpp', 'cpp/src/targets/x86_64_decode.cpp',
    'cpp/src/analysis/arm64_program_scan.cpp', 'cpp/src/core/byte_search.cpp',
    'cpp/src/core/sha256.cpp', 'cpp/src/core/page_broker.cpp', 'cpp/src/cfg/cfg_engine.cpp',
  ]) {
    assert.ok(build.listHexEngineUnits().includes(rel), rel);
    assert.equal(level(rel), '-O3', rel);
  }
});
