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

test('REG-WASM-GZIP-HEADROOM: per-item analysis and recovery units are size-optimised', () => {
  for (const rel of [
    'cpp/src/semantics/resident_ir.cpp', 'cpp/src/analysis/mini_arm64_emu.cpp',
    'cpp/src/analysis/til_engine.cpp', 'cpp/src/recovery/custom_abi_spec.cpp',
  ]) {
    assert.ok(build.listHexEngineUnits().includes(rel), rel);
    assert.equal(level(rel), '-Oz', rel);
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

test('growth of 50 KiB or more is reported, smaller changes and shrinkage are not', () => {
  const at = (rawBytes, baselineBytes = 3_684_275) => build.wasmSizeWarnings({ rawBytes, baselineBytes });
  assert.deepEqual(at(3_684_275 + 51_199), []);
  assert.deepEqual(at(3_000_000), []);
  assert.match(at(3_684_275 + 51_200)[0], /grew by 50\.0 KiB/);
  assert.match(at(3_684_275, null)[0], /not checked/);
});

test('size alone is never reported: there is no limit', () => {
  assert.deepEqual(build.wasmSizeWarnings({ rawBytes: 9_000_000, baselineBytes: 9_000_000 }), []);
});

test('REG-WASM-DEMANGLE-SIZE: all freestanding demanglers use the size policy', () => {
  for (const abi of ['llvm', 'swift', 'msvc']) {
    const rel = `cpp/src/analysis/${abi}_demangle_wasm.cpp`;
    assert.ok(fs.existsSync(path.join(ROOT, rel)), rel);
    const expected = abi === 'llvm' ? '-Os' : '-Oz';
    const args = build.demanglerCompileArgs(path.join(ROOT, rel), 'stub-dir', 'demangler.o');
    assert.deepEqual(args.filter(arg => arg.startsWith('-O')), [expected], rel);
    assert.deepEqual(args.slice(-5), ['-Istub-dir', '-c', '-o', 'demangler.o', path.join(ROOT, rel)]);
    assert.equal(args.includes('-DHEX_HAS_SWIFT_DEMANGLE=1'), abi === 'llvm');
    assert.equal(args.includes('-DHEX_HAS_MSVC_DEMANGLE=1'), abi === 'llvm');
    assert.equal(args.includes(`-I${path.join(ROOT, 'third_party/swift-demangle/include')}`), abi === 'swift');
    assert.equal(level(rel), expected, rel);
  }
});
