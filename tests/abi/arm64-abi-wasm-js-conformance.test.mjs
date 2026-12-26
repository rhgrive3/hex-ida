import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { test } from 'node:test';
import { AAPCS64_ABI, DARWIN_ARM64_ABI, DARWIN_SWIFT_ARM64_ABI } from '../../js/targets/abi/index.js';
import { getHexEngineExports } from '../../js/core/hex-engine-wasm.js';
import {
  inferArm64Abi,
  ABI_RET_KIND,
  ABI_V2_MAGIC,
  ABI_V2_VERSION,
  ABI_V2_HEADER_BYTES,
  ABI_V2_ARG_ENTRY_BYTES,
  ABI_V2_RET_CLASS,
  ABI_V2_ARG_CLASS,
  ABI_V2_COMPLETENESS_CODE,
  ABI_V2_COMPLETENESS,
  SCRATCH_CHUNK_MAX,
  decodeAbiCompleteness,
} from '../../js/analysis/wasm-abi-scanner.js';

const AAPCS64_FIXTURE_URL = new URL('../fixtures/abi-vectors/arm64-aapcs64.json', import.meta.url);
const DARWIN_FIXTURE_URL = new URL('../fixtures/abi-vectors/arm64-darwin.json', import.meta.url);

const EXPECTED_VECTORS_PER_SUITE = 83;
const EXPECTED_TOTAL_VECTORS = 166;

const WASM_ABI_CLASSIFIER_EXPORT_CANDIDATES = Object.freeze([
  'hex_classify_arm64_abi_vector',
  'hex_classify_arm64_abi',
  'hex_arm64_abi_classify',
  'hex_abi_classify_arm64',
]);

function toPlainJsonValue(value) {
  if (value === undefined) return undefined;
  if (value === null || typeof value !== 'object') return value;
  if (Array.isArray(value)) {
    return value.map((item) => {
      const normalized = toPlainJsonValue(item);
      return normalized === undefined ? null : normalized;
    });
  }
  const out = {};
  for (const key of Object.keys(value)) {
    const normalized = toPlainJsonValue(value[key]);
    if (normalized !== undefined) out[key] = normalized;
  }
  return out;
}

function executeJsClassifier(plugin, vector) {
  const opts = vector.opts ? structuredClone(vector.opts) : {};
  const input = structuredClone(vector.input);
  let raw;
  if (vector.operation === 'classifyArguments') {
    raw = plugin.classifyArguments(input, opts);
  } else if (vector.operation === 'classifyCallReturn') {
    raw = plugin.classifyCallReturn(input, opts);
  } else if (vector.operation === 'classifyFunctionReturn') {
    raw = plugin.classifyFunctionReturn({ ...opts, ...input });
  } else {
    throw new Error(`Unsupported vector operation: ${vector.operation}`);
  }
  return toPlainJsonValue(raw);
}

function loadFixture(url, expectedTarget, expectedAbiId) {
  const raw = fs.readFileSync(url, 'utf8');
  const doc = JSON.parse(raw);
  assert.equal(doc.schemaVersion, 1, `${expectedTarget}: unexpected schemaVersion`);
  assert.equal(doc.target, expectedTarget, `${expectedTarget}: target mismatch`);
  assert.equal(doc.abi.id, expectedAbiId, `${expectedTarget}: abi.id mismatch`);
  assert.ok(Array.isArray(doc.vectors), `${expectedTarget}: vectors must be an array`);
  assert.equal(
    doc.vectors.length,
    EXPECTED_VECTORS_PER_SUITE,
    `${expectedTarget}: expected ${EXPECTED_VECTORS_PER_SUITE} vectors, got ${doc.vectors.length}`,
  );
  assert.equal(doc.summary.totalVectors, doc.vectors.length, `${expectedTarget}: summary.totalVectors mismatch`);

  const seenIds = new Set();
  for (const vec of doc.vectors) {
    assert.ok(typeof vec.id === 'string' && vec.id.length > 0, `${expectedTarget}: vector missing id`);
    assert.equal(seenIds.has(vec.id), false, `${expectedTarget}: duplicate vector id ${vec.id}`);
    seenIds.add(vec.id);
  }
  return doc;
}

function sha256Hex(bytes) {
  return createHash('sha256').update(bytes).digest('hex');
}

function loadWasmExports() {
  const wasmPath = process.env.HEX_TEST_STANDALONE_WASM;
  if (wasmPath) {
    const bytes = fs.readFileSync(wasmPath);
    const mod = new WebAssembly.Module(bytes);
    const inst = new WebAssembly.Instance(mod, {});
    return { exports: inst.exports, wasmSha256: sha256Hex(bytes) };
  }
  try {
    const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
    const bundledPath = path.join(repoRoot, 'wasm/hex_engine.wasm');
    const wasmSha256 = fs.existsSync(bundledPath) ? sha256Hex(fs.readFileSync(bundledPath)) : null;
    return { exports: getHexEngineExports(), wasmSha256 };
  } catch {
    return { exports: null, wasmSha256: null };
  }
}


function resolveLlvmTool(candidates) {
  const extraDirs = ['/usr/lib/llvm-18/bin', '/usr/lib/llvm-14/bin', '/opt/homebrew/opt/llvm/bin', '/usr/local/opt/llvm/bin'];
  const pathDirs = String(process.env.PATH || '').split(path.delimiter).filter(Boolean);
  for (const name of candidates) {
    for (const dir of [...extraDirs, ...pathDirs]) {
      const full = path.join(dir, name);
      if (fs.existsSync(full)) return full;
    }
  }
  return candidates[0];
}

function compileStandaloneAbiWasmExports() {
  const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'hex-abi-wasm-'));
  try {
    const clangxx = resolveLlvmTool(['clang++-18', 'clang++']);
    const clang = resolveLlvmTool(['clang-18', 'clang']);
    const wasmLd = resolveLlvmTool(['wasm-ld-18', 'wasm-ld']);

    const rtSrc = path.join(tmpDir, 'rt.c');
    fs.writeFileSync(rtSrc, [
      '#include <stdint.h>',
      '#include <stddef.h>',
      'void* memset(void* dst, int c, size_t n) {',
      '  uint8_t* p = (uint8_t*)dst;',
      '  for (size_t i = 0; i < n; ++i) p[i] = (uint8_t)c;',
      '  return dst;',
      '}',
      'void* memcpy(void* dst, const void* src, size_t n) {',
      '  uint8_t* d = (uint8_t*)dst;',
      '  const uint8_t* s = (const uint8_t*)src;',
      '  for (size_t i = 0; i < n; ++i) d[i] = s[i];',
      '  return dst;',
      '}',
      'static uint8_t scratch_buf[256 * 1024];',
      'static uint32_t scratch_off = 0;',
      'void hex_engine_scratch_reset(void) { scratch_off = 0; }',
      'uint32_t hex_engine_scratch_alloc(uint32_t n) {',
      '  uint32_t a = (scratch_off + 7u) & ~7u;',
      '  if (a + n > sizeof(scratch_buf)) return 0;',
      '  scratch_off = a + n;',
      '  return (uint32_t)(uintptr_t)(scratch_buf + a);',
      '}',
    ].join('\n'));

    const rtObj = path.join(tmpDir, 'rt.o');
    const clsObj = path.join(tmpDir, 'classifier.o');
    const brgObj = path.join(tmpDir, 'bridge.o');
    const outWasm = path.join(tmpDir, 'abi_test.wasm');

    execFileSync(clang, ['--target=wasm32', '-O2', '-ffreestanding', '-c', rtSrc, '-o', rtObj], { stdio: 'pipe' });
    const cxxFlags = [
      '--target=wasm32', '-std=c++20', '-O2', '-fno-exceptions', '-fno-rtti', '-ffreestanding',
      '-I' + path.join(repoRoot, 'cpp/include'),
      '-I' + path.join(repoRoot, 'cpp/src/abi'),
      '-c',
    ];
    execFileSync(clangxx, [...cxxFlags, path.join(repoRoot, 'cpp/src/abi/arm64_abi_classifier.cpp'), '-o', clsObj], { stdio: 'pipe' });
    execFileSync(clangxx, [...cxxFlags, path.join(repoRoot, 'cpp/src/abi/arm64_abi_wasm_bridge.cpp'), '-o', brgObj], { stdio: 'pipe' });
    execFileSync(wasmLd, [
      '--no-entry', '--export=hex_classify_arm64_abi_vector',
      '--export=hex_engine_scratch_reset', '--export=hex_engine_scratch_alloc',
      '--initial-memory=1048576', '--max-memory=2097152',
      '-z', 'stack-size=65536', '--stack-first',
      rtObj, clsObj, brgObj, '-o', outWasm,
    ], { stdio: 'pipe' });

    const bytes = fs.readFileSync(outWasm);
    const mod = new WebAssembly.Module(bytes);
    assert.equal(WebAssembly.Module.imports(mod).length, 0, 'Standalone ABI WASM must have 0 external imports');
    return { exports: new WebAssembly.Instance(mod, {}).exports, wasmSha256: sha256Hex(bytes) };
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
}

function findWasmClassifierExport(exportsObj) {
  if (!exportsObj || typeof exportsObj !== 'object') return null;
  for (const name of WASM_ABI_CLASSIFIER_EXPORT_CANDIDATES) {
    if (typeof exportsObj[name] === 'function') {
      return { name, fn: exportsObj[name] };
    }
  }
  return null;
}

function executeWasmClassifier(exportsObj, classifierExport, targetName, vector) {
  const payload = JSON.stringify({
    target: targetName,
    operation: vector.operation,
    input: vector.input,
    opts: vector.opts ?? {},
  });
  const text = executeWasmClassifierText(exportsObj, classifierExport, payload, `${targetName}:${vector.id}`);
  assert.notEqual(text, null, `WASM classifier rejected ${targetName}:${vector.id}`);
  return JSON.parse(text);
}

function executeWasmClassifierText(exportsObj, classifierExport, payload, label) {
  const encoded = new TextEncoder().encode(payload);

  if (
    typeof exportsObj.hex_engine_scratch_reset === 'function'
    && typeof exportsObj.hex_engine_scratch_alloc === 'function'
    && exportsObj.memory?.buffer
  ) {
    exportsObj.hex_engine_scratch_reset();
    const outCap = 64 * 1024;
    const inPtr = exportsObj.hex_engine_scratch_alloc(encoded.length);
    const outPtr = exportsObj.hex_engine_scratch_alloc(outCap);
    assert.ok(inPtr && outPtr, `WASM scratch allocation failed for ${label}`);
    new Uint8Array(exportsObj.memory.buffer, inPtr, encoded.length).set(encoded);
    const written = classifierExport.fn(inPtr, encoded.length, outPtr, outCap) >>> 0;
    assert.ok(written <= outCap, `WASM classifier returned invalid length ${written} for ${label}`);
    const outText = written === 0 ? null : new TextDecoder().decode(new Uint8Array(exportsObj.memory.buffer, outPtr, written));
    exportsObj.hex_engine_scratch_reset();
    return outText;
  }

  throw new Error(`WASM export ${classifierExport.name} present without scratch allocator/memory`);
}

function packArm64(words) {
  const buf = new Uint8Array(words.length * 4);
  const dv = new DataView(buf.buffer);
  for (let i = 0; i < words.length; i += 1) {
    dv.setUint32(i * 4, words[i] >>> 0, true);
  }
  return buf;
}

function writeV2Struct(memory, outPtr, fields = {}) {
  const args = Array.isArray(fields.args) ? fields.args : [];
  const totalSize = fields.size ?? (ABI_V2_HEADER_BYTES + args.length * ABI_V2_ARG_ENTRY_BYTES);
  const dv = new DataView(memory.buffer, outPtr, Math.max(ABI_V2_HEADER_BYTES, totalSize));
  dv.setUint32(0x00, fields.magic ?? ABI_V2_MAGIC, true);
  dv.setUint32(0x04, fields.version ?? ABI_V2_VERSION, true);
  dv.setUint32(0x08, totalSize, true);
  dv.setUint32(0x0C, fields.gpArgMask ?? 0, true);
  dv.setUint32(0x10, fields.fpArgMask ?? 0, true);
  dv.setUint32(0x14, fields.gpPtrMask ?? 0, true);
  dv.setUint32(0x18, fields.fpRetMask ?? 0, true);
  dv.setUint32(0x1C, fields.gpRetMask ?? 0, true);
  dv.setUint32(0x20, fields.stackFrameBytes ?? 0, true);
  dv.setUint32(0x24, fields.stackArgBytes ?? 0, true);
  dv.setUint32(0x28, fields.insnScanned ?? 0, true);
  dv.setUint32(0x2C, fields.totalInsns ?? (fields.insnScanned ?? 0), true);
  dv.setUint8(0x30, fields.retKind ?? ABI_RET_KIND.VOID);
  dv.setUint8(0x31, fields.retClass ?? ABI_V2_RET_CLASS.VOID);
  dv.setUint8(0x32, fields.flags ?? 0);
  dv.setUint8(0x33, fields.gpArgCount ?? 0);
  dv.setUint8(0x34, fields.fpArgCount ?? 0);
  dv.setUint8(0x35, fields.variadicEvidence ?? 0);
  dv.setUint8(0x36, fields.completenessCode ?? ABI_V2_COMPLETENESS_CODE.EXACT);
  dv.setUint8(0x37, 0);
  for (let i = 0; i < args.length; i += 1) {
    const off = ABI_V2_HEADER_BYTES + i * ABI_V2_ARG_ENTRY_BYTES;
    dv.setUint8(off, args[i].argClass ?? 0);
    dv.setUint8(off + 1, args[i].widthBytes ?? 8);
    dv.setUint8(off + 2, args[i].extKind ?? 0);
    dv.setUint8(off + 3, args[i].regIndex ?? 0);
    dv.setUint32(off + 4, args[i].stackOffset ?? 0, true);
  }
}

function makeMockWasmExports({ v2Writer = null, v1Writer = null } = {}) {
  const memory = new WebAssembly.Memory({ initial: 24, maximum: 32 });
  let cursor = 1024;
  const exportsObj = {
    memory,
    hex_engine_scratch_reset() {
      cursor = 1024;
    },
    hex_engine_scratch_alloc(len) {
      const aligned = (cursor + 7) & ~7;
      if (aligned + len > memory.buffer.byteLength) return 0;
      cursor = aligned + len;
      return aligned;
    },
  };
  if (v2Writer) {
    exportsObj.hex_infer_arm64_abi_v2 = (inPtr, codeLen, outPtr, outCap) =>
      v2Writer(memory, inPtr, codeLen, outPtr, outCap);
  }
  if (v1Writer) {
    exportsObj.hex_infer_arm64_abi = (inPtr, codeLen, outPtr) =>
      v1Writer(memory, inPtr, codeLen, outPtr);
  }
  return exportsObj;
}

const aapcs64Fixture = loadFixture(AAPCS64_FIXTURE_URL, 'arm64-aapcs64', 'aapcs64');
const darwinFixture = loadFixture(DARWIN_FIXTURE_URL, 'arm64-darwin', 'darwin-arm64');

const SUITES = [
  { target: 'arm64-aapcs64', plugin: AAPCS64_ABI, fixture: aapcs64Fixture },
  { target: 'arm64-darwin', plugin: DARWIN_ARM64_ABI, fixture: darwinFixture },
];

test('ARM64 ABI fixture inventory covers all 166 vectors (83 AAPCS64 + 83 Darwin)', () => {
  const total = SUITES.reduce((sum, s) => sum + s.fixture.vectors.length, 0);
  assert.equal(aapcs64Fixture.vectors.length, 83);
  assert.equal(darwinFixture.vectors.length, 83);
  assert.equal(total, EXPECTED_TOTAL_VECTORS);
});

test('Canonical JS ABI classifiers deterministically match all 166 vectors (2x run byte-identical)', () => {
  let matched = 0;
  for (const suite of SUITES) {
    for (const vector of suite.fixture.vectors) {
      const run1 = executeJsClassifier(suite.plugin, vector);
      const run2 = executeJsClassifier(suite.plugin, vector);
      assert.equal(
        JSON.stringify(run1),
        JSON.stringify(run2),
        `${suite.target}:${vector.id} must be deterministic across repeated runs`,
      );
      assert.deepEqual(
        run1,
        vector.expected,
        `${suite.target}:${vector.id} diverged from canonical expected vector`,
      );
      matched += 1;
    }
  }
  assert.equal(matched, EXPECTED_TOTAL_VECTORS);
});

test('Independent AAPCS64 & Darwin ARM64 specification oracle checks (long double, HFA/HVA, >16B x8 sret)', () => {
  const ldArg = AAPCS64_ABI.classifyArguments({
    callPrototype: { args: [{ type: 'long double', bits: 128, bytes: 16 }] },
  });
  assert.equal(ldArg.arguments[0].location, 'register');
  assert.equal(ldArg.arguments[0].reg, 'v0');
  assert.equal(ldArg.arguments[0].abiClass, 'fp');
  assert.equal(ldArg.arguments[0].bits, 128);

  const ldSpill = AAPCS64_ABI.classifyArguments({
    callPrototype: {
      args: [
        ...Array.from({ length: 8 }, () => ({ type: 'uint64_t', bits: 64, bytes: 8 })),
        ...Array.from({ length: 8 }, () => ({ type: 'double', bits: 64, bytes: 8 })),
        { type: 'int8_t', bits: 8, bytes: 1 },
        { type: 'long double', bits: 128, bytes: 16 },
      ],
    },
  });
  assert.equal(ldSpill.arguments[17].location, 'stack');
  assert.equal(ldSpill.arguments[17].offset, 16);
  assert.equal(ldSpill.arguments[17].bytes, 16);
  assert.equal(ldSpill.arguments[17].alignment, 16);

  const ldCallRet = AAPCS64_ABI.classifyCallReturn({
    callPrototype: { returnType: 'long double', returnBits: 128 },
  });
  assert.equal(ldCallRet.reg, 'v0');
  assert.equal(ldCallRet.bits, 128);

  const ldFuncRet = AAPCS64_ABI.classifyFunctionReturn({
    returnType: 'long double',
    returnBits: 128,
  });
  assert.equal(ldFuncRet.reg, 'v0');
  assert.equal(ldFuncRet.bits, 128);

  const darwinLd128 = DARWIN_ARM64_ABI.classifyArguments({
    callPrototype: { args: [{ type: 'long double', bits: 128, bytes: 16 }] },
  });
  assert.equal(darwinLd128.arguments[0].abiClass, 'darwin-long-double-width-conflict');
  assert.equal(darwinLd128.partial, true);

  const sret24 = AAPCS64_ABI.classifyCallReturn({
    callPrototype: {
      returnType: 'struct S24',
      aggregate: true,
      bits: 192,
      bytes: 24,
      layout: {
        bits: 192,
        bytes: 24,
        members: [
          { type: 'uint64_t', bits: 64, bytes: 8, byteOffset: 0 },
          { type: 'uint64_t', bits: 64, bytes: 8, byteOffset: 8 },
          { type: 'uint64_t', bits: 64, bytes: 8, byteOffset: 16 },
        ],
      },
    },
  });
  assert.equal(sret24.indirect, true);
  assert.equal(sret24.hiddenResultPointer, 'x8');
});

test('WASM === JS 166/166 conformance (fail-closed, requires WASM ABI classifier export)', (t) => {
  const loaded = loadWasmExports();
  let wasmExports = loaded.exports;
  let wasmSha256 = loaded.wasmSha256;
  let classifierExport = findWasmClassifierExport(wasmExports);
  let sourceKind = process.env.HEX_TEST_STANDALONE_WASM ? 'standalone-env-wasm' : 'bundled-hex-engine-wasm';
  if (!classifierExport && !process.env.HEX_TEST_STANDALONE_WASM) {
    if (process.env.HEX_REQUIRE_BUNDLED_ABI_WASM === '1') {
      assert.fail(
        `Bundled hex_engine.wasm missing ABI classifier export (expected one of: ${WASM_ABI_CLASSIFIER_EXPORT_CANDIDATES.join(', ')})`,
      );
    }
    sourceKind = 'standalone-compiled-abi-wasm';
    const compiled = compileStandaloneAbiWasmExports();
    wasmExports = compiled.exports;
    wasmSha256 = compiled.wasmSha256;
    classifierExport = findWasmClassifierExport(wasmExports);
  }
  const integratedWasmVerified = sourceKind === 'bundled-hex-engine-wasm';
  if (process.env.HEX_REQUIRE_BUNDLED_ABI_WASM === '1' && (!integratedWasmVerified || !classifierExport)) {
    assert.fail(`HEX_REQUIRE_BUNDLED_ABI_WASM=1 requires bundled hex_engine.wasm (got source=${sourceKind})`);
  }
  if (!integratedWasmVerified) {
    const warn = 'WARNING: standalone fallback used — NOT integrated wasm/hex_engine.wasm verification';
    t.diagnostic(warn);
    console.warn(warn);
  }
  t.diagnostic(
    `WASM ABI conformance source=${sourceKind} integratedWasmVerified=${integratedWasmVerified} wasmSha256=${wasmSha256 ?? 'unknown'} export=${classifierExport?.name ?? 'none'}`,
  );

  assert.ok(wasmExports, 'Bundled hex_engine.wasm exports must be loaded for WASM === JS conformance');
  assert.ok(
    classifierExport,
    `WASM ABI classifier export missing from hex_engine.wasm (expected one of: ${WASM_ABI_CLASSIFIER_EXPORT_CANDIDATES.join(', ')})`,
  );

  let matched = 0;
  for (const suite of SUITES) {
    for (const vector of suite.fixture.vectors) {
      const jsResult = executeJsClassifier(suite.plugin, vector);
      const wasmResult = executeWasmClassifier(wasmExports, classifierExport, suite.target, vector);
      assert.deepEqual(
        wasmResult,
        jsResult,
        `WASM (${classifierExport.name}) !== JS on ${suite.target}:${vector.id}`,
      );
      matched += 1;
    }
  }
  assert.equal(matched, EXPECTED_TOTAL_VECTORS);
});

test('source-built ARM64 ABI bridge preserves mixed register banks and structured aggregate returns', () => {
  const { exports: wasmExports } = compileStandaloneAbiWasmExports();
  const swiftClassifier = findWasmClassifierExport(wasmExports);
  // ARM64-ABI-R1-001..004: a type name is not a partial keyword, and
  // positive FP lane evidence does not require an explicit HFA hint.
  for (const {target, plugin} of SUITES) {
    for (const type of ['float_bits','double_word','VectorClock','StructOffset','InternalId']) {
      const vector = {id:type,operation:'classifyArguments',input:{callPrototype:{args:[{type,bits:16}]}}};
      const expected = executeJsClassifier(plugin, vector);
      assert.equal(expected.arguments[0].reg, 'x0');
      if (target === 'arm64-darwin') assert.equal(expected.arguments[0].extension, 'zero-extend-to-32');
      assert.deepEqual(executeWasmClassifier(wasmExports, swiftClassifier, target, vector), expected);
    }
    for (const [type, bits] of [['float_t', 32], ['double_t', 64], ['simd_float4', 128]]) {
      const proto = {args:[{type, bits}], returnType:type, returnBits:bits, returnsValue:true};
      for (const operation of ['classifyArguments','classifyCallReturn','classifyFunctionReturn']) {
        const vector = {id:type,operation,input:
          operation === 'classifyFunctionReturn' ? {functionPrototype:proto} : {callPrototype:proto}};
        const expected = executeJsClassifier(plugin, vector);
        assert.equal(expected.arguments?.[0].reg ?? expected.reg, 'v0');
        assert.deepEqual(executeWasmClassifier(wasmExports, swiftClassifier, target, vector), expected);
      }
    }
    // PR #10198: even a complete SIMD keyword can be a struct tag.
    const pair = {type:'struct vector', bits:128, bytes:16, alignment:8,
      members:[0,8].map(byteOffset => ({type:'uint64_t', bits:64, bytes:8, alignment:8, byteOffset}))};
    const proto = {...pair, args:[pair], returnType:pair.type, returnBits:128, returnsValue:true};
    for (const operation of ['classifyArguments','classifyCallReturn','classifyFunctionReturn']) {
      const vector = {id:'vector-tag', operation, input:
        operation === 'classifyFunctionReturn' ? {functionPrototype:proto} : {callPrototype:proto}};
      const expected = executeJsClassifier(plugin, vector);
      assert.deepEqual(expected.arguments?.[0].regs ?? expected.regs, ['x0','x1']);
      assert.deepEqual(executeWasmClassifier(wasmExports, swiftClassifier, target, vector), expected);
    }
    for (const last of ['float','int',null]) {
      const members = ['float','float',last].map((type, i) =>
        ({...(type ? {type} : {}),bits:32,bytes:4,byteOffset:4*i,alignment:4}));
      const shape = {type:'struct Point',members,bits:96,bytes:12,alignment:4,aggregate:true};
      const proto = {...shape,args:[shape],returnType:shape.type,returnBits:96,returnsValue:true};
      for (const operation of ['classifyArguments','classifyCallReturn','classifyFunctionReturn']) {
        const vector = {id:'flat-typed',operation,input:
          operation === 'classifyFunctionReturn' ? {functionPrototype:proto} : {callPrototype:proto}};
        const expected = executeJsClassifier(plugin, vector);
        assert.deepEqual(expected.arguments?.[0].regs ?? expected.regs, last === 'float' ? ['v0','v1','v2'] : ['x0','x1']);
        assert.deepEqual(executeWasmClassifier(wasmExports, swiftClassifier, target, vector), expected);
      }
    }
  }
  // PR #10198: signed aliases, explicit overrides, and unrelated identifiers.
  const narrow = [
    [{type:'int_least8_t',bits:8}, true], [{type:'int_least16_t',bits:16}, true],
    [{type:'int_fast8_t',bits:8}, true], [{type:'int_fast16_t',bits:16}, true],
    [{type:'const int_fast8_t',bits:8}, true], [{type:'short',bits:16}, true],
    [{type:'signed char',bits:8}, true], [{type:'__int16',bits:16}, true],
    [{type:'InternalId',bits:16}, false], [{type:'uint_least8_t',bits:8}, false],
    [{type:'int_fast16_t_extra',bits:16}, false], [{type:'unsigned short int',bits:16}, false],
    [{type:'int_least8_t',bits:8,signed:false}, false], [{type:'InternalId',bits:16,signed:true}, true],
  ];
  for (const [param, signed] of narrow) {
    const vector = {id:param.type, operation:'classifyArguments', input:{callPrototype:{args:[param]}}};
    const expected = executeJsClassifier(DARWIN_ARM64_ABI, vector);
    assert.equal(expected.arguments[0].extension, signed ? 'sign-extend-to-32' : 'zero-extend-to-32', param.type);
    assert.deepEqual(executeWasmClassifier(wasmExports, swiftClassifier, 'arm64-darwin', vector), expected);
  }
  for (const [flags, regs] of [
    [{swiftThrows:false,swift_throws:true}, ['x21']],
    [{swiftAsync:false,swift_async:true}, ['x22']],
    [{throws:false,swift_throws:true,async:false,swift_async:true}, ['x21','x22']],
    [{swift_throws:'true',swift_async:1}, []],
  ]) {
    const vector = {id:'swift-snake-case', operation:'classifyArguments', input:{callPrototype:{args:[], ...flags}}};
    const expected = executeJsClassifier(DARWIN_SWIFT_ARM64_ABI, vector);
    assert.deepEqual(expected.srcs.map(src => src.reg), regs);
    assert.deepEqual(executeWasmClassifier(wasmExports, swiftClassifier, 'arm64-darwin-swift', vector), expected);
  }
  // B10-001: distinct Swift aliases are affirmative even when another key is false.
  for (const flags of [{swiftThrows:false,throws:true}, {swiftAsync:false,async:true},
      {swiftThrows:true,throws:false,swiftAsync:true,async:false}, {throws:false,async:false}]) {
    const vector = { id:'swift-argument-aliases', operation:'classifyArguments',
      input:{callPrototype:{args:[{type:'int',bits:32}], ...flags}} };
    const expected = executeJsClassifier(DARWIN_SWIFT_ARM64_ABI, vector);
    const actual = executeWasmClassifier(wasmExports, swiftClassifier, 'arm64-darwin-swift', vector);
    assert.deepEqual(actual, expected);
  }
  // B10-003/004: exactly one JSON value, targeting a supported ABI.
  const rawPayload = target => JSON.stringify({target,operation:'classifyArguments',input:{callPrototype:{args:[]}}});
  const readPayload = text => executeWasmClassifierText(wasmExports, swiftClassifier, text, 'ABI payload');
  const valid = rawPayload('arm64-aapcs64');
  for (const tail of ['junk', '{}', '\0', ' 42']) assert.equal(readPayload(valid + tail), null);
  for (const target of ['x86_64', 'arm64-unknown', '']) assert.equal(readPayload(rawPayload(target)), null);
  assert.ok(readPayload(valid + ' \t\r\n'));
  // B10-005: an explicitly void prototype takes precedence over an outer true.
  for (const {target, plugin} of SUITES) {
    const vector = {id:'explicit-void-prototype',operation:'classifyFunctionReturn',
      input:{returnsValue:true,functionPrototype:{returnsValue:false,returnType:'int',returnBits:32}}};
    assert.equal(executeJsClassifier(plugin, vector), null);
    assert.equal(executeWasmClassifier(wasmExports, swiftClassifier, target, vector), null);
  }
  // AUDIT-R2-D-01: pointer-like tags cannot overrule explicit by-value
  // metadata at the real source-built WASM bridge boundary.
  for (const { target, plugin } of SUITES) {
    const aggregate = { type:'struct Block', aggregate:true, pointer:false, bits:192, bytes:24, alignment:8,
      members:Array.from({length:3}, (_, i) => ({type:'uint64_t',bits:64,bytes:8,alignment:8,byteOffset:8*i})) };
    const proto = { args:[aggregate], ...aggregate, returnType:aggregate.type, returnBits:192, returnsValue:true };
    for (const operation of ['classifyArguments','classifyCallReturn','classifyFunctionReturn']) {
      const vector = { id:'R2-D-01-named-by-value-aggregate', operation,
        input:operation === 'classifyFunctionReturn' ? {functionPrototype:proto} : {callPrototype:proto} };
      const expected = executeJsClassifier(plugin, vector);
      const actual = executeWasmClassifier(wasmExports, swiftClassifier, target, vector);
      if (operation === 'classifyArguments') {
        assert.equal(expected.arguments[0].abiClass, 'aggregate-indirect-copy');
        assert.equal(actual.arguments[0].abiClass, expected.arguments[0].abiClass);
        assert.equal(actual.arguments[0].pointeeBits, expected.arguments[0].pointeeBits);
      } else {
        assert.equal(expected.hiddenResultPointer, 'x8');
        assert.equal(actual.hiddenResultPointer, expected.hiddenResultPointer);
        assert.equal(actual.indirect, true);
      }
    }
  }
  // AUDIT-R2-D-03: the bounded JSON bridge never treats a shortened label
  // or unsupported Unicode escape as a normal ABI request.
  const raw = (name) => `{"target":"arm64-aapcs64","operation":"classifyArguments","note":"${name}","input":{"callPrototype":{"args":[]}}}`;
  const runRaw = (name) => executeWasmClassifierText(wasmExports, swiftClassifier, raw(name), 'bounded JSON note');
  assert.notEqual(runRaw('a'.repeat(1023)), null);
  assert.notEqual(runRaw(String.raw`line\tquote\"さん`), null);
  assert.equal(runRaw('a'.repeat(1024)), null);
  assert.equal(runRaw(String.raw`K\u00E4se`), null);

  // PR #10194 MEM-001. Unknown fields also traverse the bounded JSON parser.
  for (const [open, close] of [['[', ']'], ['{"a":', '}']]) {
    const nested = depth => executeWasmClassifierText(wasmExports, swiftClassifier,
      raw('').replace('""', open.repeat(depth) + '0' + close.repeat(depth)), 'nested JSON note');
    assert.notEqual(nested(63), null);
    assert.equal(nested(3000), null);
    assert.equal(nested(64), null);
    assert.notEqual(runRaw('after rejection'), null);
  }

  // A named aggregate's structured return alias is sufficient without
  // duplicate top-level aggregate:true or pointer:false markers.
  const fields = Array.from({length:3}, (_, i) => ({type:'uint64_t',bits:64,bytes:8,alignment:8,byteOffset:8*i}));
  const layout = {bits:192,bytes:24,alignment:8,members:fields};
  for (const { target, plugin } of SUITES) {
    for (const operation of ['classifyCallReturn','classifyFunctionReturn']) {
      const proto = { returnType:'struct Block', returnAggregate:layout, returnsValue:true };
      const key = operation === 'classifyFunctionReturn' ? 'functionPrototype' : 'callPrototype';
      const vector = { id:'structured-return-pointer-name', operation, input:{ [key]:proto } };
      const expected = executeJsClassifier(plugin, vector);
      const actual = executeWasmClassifier(wasmExports, swiftClassifier, target, vector);
      assert.equal(expected.hiddenResultPointer, 'x8');
      assert.equal(actual.hiddenResultPointer, 'x8');
      assert.equal(actual.indirect, true);
      for (const flags of [{aggregate:'unknown'}, {isAggregate:'unknown'},
        {pointer:'unknown'}, {isPointer:'unknown'}]) {
        const invalid = {...vector,input:{[key]:{...proto,...flags}}};
        const refused = executeJsClassifier(plugin, invalid);
        assert.equal(refused.reg, null);
        assert.equal(refused.partial, true);
        assert.equal(refused.reason, 'abi-prototype-metadata-invalid');
        assert.deepEqual(executeWasmClassifier(wasmExports, swiftClassifier, target, invalid), refused);
      }
      const mirroredNull = {...vector,input:{[key]:{...proto,aggregate:null}}};
      assert.equal(executeJsClassifier(plugin, mirroredNull).hiddenResultPointer, 'x8');
      assert.equal(executeWasmClassifier(wasmExports, swiftClassifier, target, mirroredNull).hiddenResultPointer, 'x8');
    }
    // AUDIT-R2-D-02: count the indirect argument only when its address
    // spills to the stack, not when it fits in a general-purpose register.
    const aggregate = {type:'struct Chunk',aggregate:true,...layout};
    for (const prefixCount of [0, 8]) {
      const args = [...Array.from({length:prefixCount}, () => ({type:'uint64_t',bits:64})), aggregate];
      const vector = { id:'indirect-copy-stack-pointer', operation:'classifyArguments', input:{callPrototype:{args}} };
      const expected = executeJsClassifier(plugin, vector);
      const actual = executeWasmClassifier(wasmExports, swiftClassifier, target, vector);
      assert.equal(expected.arguments.at(-1).location, prefixCount ? 'stack' : 'register');
      assert.equal(actual.arguments.at(-1).location, expected.arguments.at(-1).location);
      assert.equal(expected.stackArgsMayContainPointers, prefixCount > 0);
      assert.equal(actual.stackArgsMayContainPointers, prefixCount > 0);
    }
  }
  // Keep Darwin's explicit non-binary64 long-double return guard even
  // when the descriptor also contains a contradictory pointer flag.
  const conflicting = { returnType:'long double', returnBits:128, pointer:true };
  for (const operation of ['classifyCallReturn','classifyFunctionReturn']) {
    const vector = { id:'R2-D-01-conflicting-Darwin-pointer-long-double', operation,
      input:operation === 'classifyCallReturn' ? {callPrototype:conflicting} : {functionPrototype:conflicting} };
    const jsResult = executeJsClassifier(DARWIN_ARM64_ABI, vector);
    const wasmResult = executeWasmClassifier(wasmExports, swiftClassifier, 'arm64-darwin', vector);
    assert.equal(jsResult.partial, true);
    assert.equal(jsResult.unsupported, true);
    assert.deepEqual(wasmResult, jsResult);
  }
  const complexReturn = { returnType:'double _Complex', returnBits:128 };
  for (const hint of [{elementBits:64}, {memberBits:64}, {members:[]},
    {fields:[]}, {elements:[]}, {layout:{bits:64,bytes:8,members:[]}}]) {
    for (const [input, opts] of [[{}, {...complexReturn,...hint}], [{...complexReturn,...hint}, {}]]) {
      const vector = { id:'swift-complex-top-level-member-hint', operation:'classifyFunctionReturn', input, opts };
      const expected = executeJsClassifier(DARWIN_SWIFT_ARM64_ABI, vector);
      assert.deepEqual(expected.regs, ['v0','v1']);
      assert.deepEqual(executeWasmClassifier(wasmExports, swiftClassifier, 'arm64-darwin-swift', vector), expected);
    }
  }
  const swiftPrototypeVector = { id:'swift-complex-prototype-member-hint', operation:'classifyFunctionReturn',
    input:{ functionPrototype:{...complexReturn,elementBits:64} } };
  const expected = executeJsClassifier(DARWIN_SWIFT_ARM64_ABI, swiftPrototypeVector);
  assert.equal(expected.partial, true);
  assert.deepEqual(expected.regs, []);
  assert.deepEqual(executeWasmClassifier(wasmExports, swiftClassifier, 'arm64-darwin-swift', swiftPrototypeVector), expected);
  for (const returnType of ['Complex', 'ns::Complex', 'std::complex<double>', 'NamedTuple']) {
    const result = {returnType,returnClass:'tuple',aggregate:true,returnBits:192};
    for (const [input, opts] of [[result, {}], [{}, result]]) {
      const vector = { id:'swift-named-tuple-without-prototype', operation:'classifyFunctionReturn', input, opts };
      const expectedTuple = executeJsClassifier(DARWIN_SWIFT_ARM64_ABI, vector);
      const actualTuple = executeWasmClassifier(wasmExports, swiftClassifier, 'arm64-darwin-swift', vector);
      assert.deepEqual(expectedTuple.regs, ['x0','x1','x2']);
      assert.deepEqual(actualTuple.regs, expectedTuple.regs);
      assert.deepEqual(actualTuple.pieces, expectedTuple.pieces);
      assert.equal(actualTuple.bits, 192);
      assert.equal(actualTuple.aggregate, true);
      assert.equal(Boolean(actualTuple.partial || actualTuple.indirect), false);
    }
  }
  // #10047: No returnClass hint: the alias/layout itself must distinguish
  // a named Swift tuple from C complex. Test both placements and split input.
  const tupleMembers = Array.from({length:3}, (_, i) => ({
    type:'uint64_t', bits:64, bytes:8, alignment:8, byteOffset:i*8,
  }));
  for (const hint of [
    {isAggregate:true},
    {members:tupleMembers, bytes:24, alignment:8},
    {layout:{bits:192, bytes:24, alignment:8, members:tupleMembers}},
    {returnAggregate:{bits:192, bytes:24, alignment:8, members:tupleMembers}},
  ]) {
    const scalar = {returnType:'Complex', returnBits:192};
    for (const [input, opts] of [
      [{...scalar,...hint}, {}], [{}, {...scalar,...hint}],
      [hint, scalar], [scalar, hint],
    ]) {
      const vector = {id:'swift-named-tuple-alias-or-layout', operation:'classifyFunctionReturn', input, opts};
      const expected = executeJsClassifier(DARWIN_SWIFT_ARM64_ABI, vector);
      const actual = executeWasmClassifier(wasmExports, swiftClassifier, 'arm64-darwin-swift', vector);
      assert.deepEqual(expected.regs, ['x0','x1','x2']);
      assert.deepEqual(actual.regs, expected.regs);
      assert.deepEqual(actual.pieces, expected.pieces);
      assert.equal(actual.bits, 192);
      assert.equal(Boolean(actual.partial || actual.indirect), false);
    }
  }
  // Distinct aliases OR together; same-key input masks defaults.
  for (const [input, opts, throwsError] of [
    [{throws:true}, {swiftThrows:false}, true],
    [{swiftThrows:true}, {throws:false}, true],
    [{swiftThrows:false}, {swiftThrows:true}, false],
    [{throws:false}, {throws:true}, false],
    [{swiftThrows:false, throws:true}, {}, true],
  ]) {
    const vector = {id:'swift-throws-alias-merge', operation:'classifyFunctionReturn',
      input, opts:{returnType:'int64_t', returnBits:64, ...opts}};
    const expected = executeJsClassifier(DARWIN_SWIFT_ARM64_ABI, vector);
    const actual = executeWasmClassifier(wasmExports, swiftClassifier, 'arm64-darwin-swift', vector);
    assert.equal(expected.reg, 'x0');
    assert.equal(expected.regs, undefined);
    assert.equal(expected.swiftErrorReg, throwsError ? 'x21' : undefined);
    assert.deepEqual(actual, expected);
  }
  const scalarReturn = {returnType:'int64_t', returnBits:64};
  for (const [input, opts, throwsError] of [
    [{functionPrototype:{...scalarReturn,swiftThrows:false,throws:true}}, {}, true],
    [{functionPrototype:{...scalarReturn,swiftThrows:true},swiftThrows:false}, {}, true],
    [{functionPrototype:{...scalarReturn,throws:false},throws:true}, {}, true],
    [{functionPrototype:{...scalarReturn,throws:false},throws:false}, {throws:true}, false],
    [{functionPrototype:{...scalarReturn,swiftThrows:false}}, {throws:true}, true],
  ]) {
    const vector = {id:'swift-throws-prototype-merge',operation:'classifyFunctionReturn',input,opts};
    const expected = executeJsClassifier(DARWIN_SWIFT_ARM64_ABI, vector);
    assert.equal(expected.reg, 'x0');
    assert.equal(expected.swiftErrorReg, throwsError ? 'x21' : undefined);
    assert.deepEqual(executeWasmClassifier(wasmExports, swiftClassifier, 'arm64-darwin-swift', vector), expected);
  }
  for (const [prototype, opts] of [
    [{...scalarReturn,swiftThrows:false,throws:true}, {}],
    [{...scalarReturn,swiftThrows:false}, {throws:true}],
  ]) {
    const vector = {id:'swift-call-throws-alias', operation:'classifyCallReturn', input:{callPrototype:prototype},opts};
    const expected = executeJsClassifier(DARWIN_SWIFT_ARM64_ABI, vector);
    assert.equal(expected.reg, 'x0');
    assert.equal(expected.swiftErrorReg, 'x21');
    assert.deepEqual(executeWasmClassifier(wasmExports, swiftClassifier, 'arm64-darwin-swift', vector), expected);
  }
  const maskedAlias = {id:'swift-aggregate-alias-input-false', operation:'classifyFunctionReturn',
    input:{isAggregate:false}, opts:{returnType:'Complex',returnBits:192,isAggregate:true}};
  const maskedAliasJs = executeJsClassifier(DARWIN_SWIFT_ARM64_ABI, maskedAlias);
  assert.deepEqual(maskedAliasJs.regs, []);
  assert.equal(maskedAliasJs.partial, true);
  assert.deepEqual(executeWasmClassifier(wasmExports, swiftClassifier, 'arm64-darwin-swift', maskedAlias), maskedAliasJs);
  const classifierExport = findWasmClassifierExport(wasmExports);
  assert.ok(classifierExport);
  const f64 = { type:'double', bits:64, bytes:8 };
  const u64 = { type:'uint64_t', bits:64, bytes:8, alignment:8 };
  const pairLayout = (member) => ({
    bits:128, bytes:16, alignment:8,
    members:[{ ...member, byteOffset:0 }, { ...member, byteOffset:8 }],
  });
  for (const suite of SUITES) {
    const mixed = {
      id:'mixed-banks-pointer-word-pair', operation:'classifyArguments',
      input:{ callPrototype:{ args:[
        { type:'double *', bits:64, bytes:8 }, f64,
        { type:'struct IPair', aggregate:true, layout:pairLayout(u64) }, f64,
      ] } },
    };
    const args = executeWasmClassifier(wasmExports, classifierExport, suite.target, mixed);
    assert.deepEqual(args, executeJsClassifier(suite.plugin, mixed));
    assert.deepEqual(args.srcs.map(({ reg }) => reg), ['x0', 'v0', 'x1', 'x2', 'v1']);
    for (const [member, abi, regs] of [
      [u64, {}, ['x0', 'x1']],
      [f64, { hfa:true }, ['v0', 'v1']],
    ]) {
      const type = { returnType:'struct Pair', returnBits:128 };
      for (const proto of [
        { ...type, returnAggregate:{ ...abi, ...pairLayout(member) } },
        { ...type, returnAggregate:{ ...abi, layout:pairLayout(member) } },
        ...['fields', 'elements'].map(alias => {
          const { members, ...layout } = pairLayout(member);
          return { ...type, returnAggregate:{ ...abi, ...layout, [alias]:members } };
        }),
        { ...type, returnAggregate:{ ...abi, ...pairLayout(member), fields:pairLayout(member).members } },
        { ...type, returnAggregate:{ ...abi, members:2, layout:pairLayout(member) } },
      ]) {
        for (const [operation, input] of [
          ['classifyCallReturn', { callPrototype:proto }],
          ['classifyFunctionReturn', { functionPrototype:proto }],
        ]) {
          const vec = { id:'structured-aggregate-return', operation, input };
          const expected = executeJsClassifier(suite.plugin, vec);
          assert.deepEqual(expected.regs, regs);
          assert.equal(expected.partial, undefined);
          assert.deepEqual(executeWasmClassifier(wasmExports, classifierExport, suite.target, vec), expected,
            `${suite.target} ${operation} ${regs.join(',')}`);
        }
      }
    }
    const result = { returnType:'double', returnBits:64 };
    for (const [input, opts, reg] of [
      [{ ...result, returnsValue:false }, {}, null],
      [{ ...result, returnsValue:false }, { returnsValue:true }, null],
      [{ ...result, returnsValue:true }, { returnsValue:false }, 'v0'],
      [{ functionPrototype:{ ...result, returnsValue:false }, returnsValue:true }, {}, null],
      [{ functionPrototype:{ ...result, returnsValue:true } }, { returnsValue:false }, null],
      [{ functionPrototype:result }, {}, 'v0'],
    ]) {
      const vec = { id:'explicit-no-return', operation:'classifyFunctionReturn', input, opts };
      const expected = executeJsClassifier(suite.plugin, vec);
      assert.deepEqual(expected, reg ? { reg, bits:64 } : null);
      assert.deepEqual(executeWasmClassifier(wasmExports, classifierExport, suite.target, vec), expected);
    }
    // #10047: alias selection is independent of top-level scalar hints.
    // Check the independent ABI register oracle as well as JS/WASM parity.
    for (const [input, opts, expected] of [
      [{ functionPrototype:null, prototype:{ returnType:'int64_t', returnBits:64 } },
        { functionPrototype:result, ...result }, { reg:'v0', bits:64 }],
      [{ functionPrototype:{ returnType:'int64_t', returnBits:64 } },
        { returnType:'float', returnBits:32 }, { reg:'v0', bits:32 }],
      [{ functionPrototype:result, returnType:'int64_t' },
        { returnType:'float', returnBits:64 }, { reg:'x0', bits:64 }],
      [{ functionPrototype:result, returnType:null, returnBits:null },
        { returnType:'int32_t', returnBits:32 }, { reg:'v0', bits:64 }],
    ]) {
      const vec = { id:'function-return-merged-scalar-hints', operation:'classifyFunctionReturn', input, opts };
      assert.deepEqual(executeJsClassifier(suite.plugin, vec), expected, suite.target);
      assert.deepEqual(executeWasmClassifier(wasmExports, classifierExport, suite.target, vec), expected, suite.target);
    }
    // #10047: explicit scalar overrides and every complex width witness
    // are independent; null input keys mask defaults with no prototype.
    for (const [input, opts, expected] of [
      [{ returnType:null }, { returnType:'float', returnBits:32 }, null],
      [{ returnClass:null }, { returnClass:'fp', returnBits:32 }, null],
      [{ returnType:null, returnsValue:null }, { returnType:'float', returnsValue:true, returnBits:32 }, null],
      [{ returnType:'float', returnBits:null }, { returnBits:32 }, { reg:'v0', bits:64 }],
    ]) {
      const vec = { id:'function-return-no-prototype-mask', operation:'classifyFunctionReturn', input, opts };
      assert.deepEqual(executeJsClassifier(suite.plugin, vec), expected, suite.target);
      assert.deepEqual(executeWasmClassifier(wasmExports, classifierExport, suite.target, vec), expected, suite.target);
    }
    for (const [proto, opts, partial] of [
      [{ returnType:'double _Complex', returnBits:64 }, { returnBits:128 }, true],
      [{ returnType:'double _Complex', returnBits:128, bits:64 }, { returnBits:128 }, true],
      [{ returnType:'double _Complex', returnBits:128, sizeBits:64 }, { returnBits:128 }, true],
      [{ returnType:'double _Complex', returnBits:128 }, { returnBits:128 }, false],
      [{ returnType:'double _Complex', sizeBits:128 }, {}, false],
       ...['memberCount','count','elementBits','memberBits','returnElementBits','hfaCount','hvaCount'].flatMap(key =>
         [3,0,null].map(value => [{ returnType:'double _Complex', sizeBits:128, [key]:value }, {}, true])),
    ]) {
      const vec = { id:'function-return-complex-width-evidence', operation:'classifyFunctionReturn',
        input:{ functionPrototype:proto }, opts };
      const js = executeJsClassifier(suite.plugin, vec);
      const wasm = executeWasmClassifier(wasmExports, classifierExport, suite.target, vec);
      assert.equal(!!js.partial, partial, suite.target);
      assert.deepEqual(js.regs, partial ? [] : ['v0','v1'], suite.target);
      assert.deepEqual(wasm, js, suite.target);
    }
    // A member count in top-level options is not a prototype member hint.
    // Cover both input/default placement and contrast the prototype cases above.
    for (const [key,value] of [
      ...['memberCount','count','returnElementBits','hfaCount','hvaCount','elementBits','memberBits']
        .flatMap(key => [0,64,3].map(value => [key,value])),
      ['members',[]], ['fields',[]], ['elements',[]],
      ['layout',{bits:64,bytes:8,members:[]}],
      ['returnAggregate',{bits:64,bytes:8,members:[]}],
      ['bytes',8], ['sizeBytes',8], ['alignment',4],
      ['hfa',false], ['hva',true], ['aggregate',true],
      ['indirectResult',true],
    ]) {
      for (const [input, opts] of [
        [{}, { returnType:'double _Complex', returnBits:128, [key]:value }],
        [{ returnType:'double _Complex', returnBits:128, [key]:value }, {}],
        [{ [key]:value }, { returnType:'double _Complex', returnBits:128 }],
      ]) {
        const vec = { id:'function-return-top-level-member-hint', operation:'classifyFunctionReturn', input, opts };
        const js = executeJsClassifier(suite.plugin, vec);
        assert.equal(!!js.partial, false, suite.target);
        assert.deepEqual(js.regs, ['v0','v1'], suite.target);
        assert.deepEqual(executeWasmClassifier(wasmExports, classifierExport, suite.target, vec), js, suite.target);
      }
    }
    for (const [operation, input] of [
      ['classifyCallReturn', { callPrototype:{ returnType:'const long double' } }],
      ['classifyFunctionReturn', { returnType:'const long double' }],
    ]) {
      const vec = { id:'implicit-long-double-width', operation, input };
      const expected = { reg:'v0', bits:suite.target === 'arm64-darwin' ? 64 : 128 };
      assert.deepEqual(executeJsClassifier(suite.plugin, vec), expected);
      assert.deepEqual(executeWasmClassifier(wasmExports, classifierExport, suite.target, vec), expected);
    }
    const incompatible = {
      id:'incompatible-long-double-no-return', operation:'classifyFunctionReturn',
      input:{ returnType:'long double', returnBits:128, returnsValue:true },
    };
    const expectedIncompatible = executeJsClassifier(suite.plugin, incompatible);
    if (suite.target === 'arm64-darwin') assert.equal(expectedIncompatible.unsupported, true);
    else assert.deepEqual(expectedIncompatible, { reg:'v0', bits:128 });
    assert.deepEqual(executeWasmClassifier(wasmExports, classifierExport, suite.target, incompatible),
      expectedIncompatible);
    // An explicit HFA hint cannot override member base types. Equal widths
    // alone don't turn a pair of double and uint64_t into an FP result.
    for (const hfaDescriptor of [{ returnAggregate:{ hfa:true } }, { returnClass:'hfa' }]) {
      const heterogeneous = {
        id:'structured-aggregate-heterogeneous-hfa', operation:'classifyCallReturn',
        input:{ callPrototype:{
          returnType:'struct Mixed', returnBits:128, ...hfaDescriptor,
          returnAggregate:{
            ...hfaDescriptor.returnAggregate, bits:128, bytes:16,
            members:[{ ...f64, byteOffset:0 }, { ...u64, byteOffset:8 }],
          },
        } },
      };
      const wasmMixed = executeWasmClassifier(wasmExports, classifierExport, suite.target, heterogeneous);
      assert.equal(wasmMixed.partial, true);
      assert.deepEqual(wasmMixed.regs, []);
    }
    for (const aggregate of [
      { ...pairLayout(u64), fields:pairLayout(f64).members },
      { ...pairLayout(u64), layout:{ members:3 } },
      { ...pairLayout(u64), members:[{ ...u64, byteOffset:1.5 }, { ...u64, byteOffset:8 }] },
      { ...pairLayout(u64), members:[{ ...u64 }, { ...u64, byteOffset:8 }] },
      { ...pairLayout(u64), members:[{ ...u64, byteOffset:0, offset:1 }, { ...u64, byteOffset:8 }] },
      { ...pairLayout(u64), members:[{ ...u64, byteOffset:0, alignment:1.5 }, { ...u64, byteOffset:8 }] },
      { ...pairLayout(u64), members:[{ ...u64, byteOffset:0, alignment:3 }, { ...u64, byteOffset:8 }] },
      { ...pairLayout(u64), members:[{ ...u64, byteOffset:0 }], paddingBytes:[{ byteOffset:8, offsetBytes:4, bytes:8 }] },
      { ...pairLayout(u64), members:[{ ...u64, byteOffset:0 }], padding:[{ byteOffset:8, bytes:8, length:4 }] },
      { ...pairLayout(u64), layout:{ members:2.5 } },
      { ...pairLayout(u64), layout:{ members:4294967298 } },
      { ...pairLayout(u64), layout:{ members:Number.MAX_SAFE_INTEGER } },
      { ...pairLayout(u64), layout:{ members:Number.MAX_SAFE_INTEGER + 1 } },
      { ...pairLayout(u64), padding:[], paddings:[{ byteOffset:8, bytes:8 }] },
      { ...pairLayout(u64), paddingBytes:[{ byteOffset:8, bytes:8 }] },
      { ...pairLayout(u64), paddings:[{ byteOffset:8, bytes:8 }] },
    ]) {
      const vec = { id:'structured-aggregate-conflicting-aliases', operation:'classifyCallReturn',
        input:{ callPrototype:{ returnType:'struct Pair', returnBits:128, returnAggregate:aggregate } } };
      const expected = executeJsClassifier(suite.plugin, vec);
      assert.equal(expected.partial, true);
      assert.deepEqual(executeWasmClassifier(wasmExports, classifierExport, suite.target, vec), expected);
    }
    if (suite.target === 'arm64-darwin') {
      for (const [returnBits, expectedReason] of [
        [64, null], [null, null], [1.5, 'abi-prototype-metadata-invalid'],
      ]) {
        const vec = {
          id:'darwin-return-metadata-input-overrides-default', operation:'classifyFunctionReturn',
          input:{ returnType:'double', returnBits }, opts:{ returnBits:2.5 },
        };
        const expected = executeJsClassifier(suite.plugin, vec);
        assert.deepEqual(expected, expectedReason ? {
          reg:null, partial:true, exact:false, certainty:'unknown', reason:expectedReason,
        } : { reg:'v0', bits:64 });
        assert.deepEqual(executeWasmClassifier(wasmExports, classifierExport, suite.target, vec), expected);
      }
    }
    const padded = {
      id:'structured-aggregate-valid-padding-alias', operation:'classifyCallReturn',
      input:{ callPrototype:{ returnType:'struct Padded', returnBits:128, returnAggregate:{
        ...pairLayout(u64), members:[{ ...u64, byteOffset:0 }],
        paddingBytes:[{ offsetBytes:8, sizeBytes:8 }],
      } } },
    };
    const paddedExpected = executeJsClassifier(suite.plugin, padded);
    assert.equal(paddedExpected.partial, undefined);
    assert.deepEqual(executeWasmClassifier(wasmExports, classifierExport, suite.target, padded), paddedExpected);
    const conflict = {
      id:'structured-aggregate-conflicting-width', operation:'classifyCallReturn',
      input:{ callPrototype:{ returnType:'struct Pair', returnBits:64, returnAggregate:pairLayout(u64) } },
    };
    const expectedConflict = executeJsClassifier(suite.plugin, conflict);
    assert.equal(expectedConflict.partial, true);
    const wasmConflict = executeWasmClassifier(wasmExports, classifierExport, suite.target, conflict);
    assert.equal(wasmConflict.partial, true);
    assert.equal(wasmConflict.reason, expectedConflict.reason);
    assert.deepEqual(wasmConflict.regs, []);
  }
});

test('wasm-abi-scanner v2 bridge decodes header, v2 fields, args, and all completeness states', () => {
  const sample = packArm64([
    0x1E612800, // fadd d0, d0, d1
    0xD65F03C0, // ret
  ]);

  const states = [
    { code: ABI_V2_COMPLETENESS_CODE.EXACT, expected: ABI_V2_COMPLETENESS.EXACT, truncated: false },
    { code: ABI_V2_COMPLETENESS_CODE.PARTIAL, expected: ABI_V2_COMPLETENESS.PARTIAL, truncated: false },
    { code: ABI_V2_COMPLETENESS_CODE.TRUNCATED, expected: ABI_V2_COMPLETENESS.TRUNCATED, truncated: true },
    { code: ABI_V2_COMPLETENESS_CODE.UNKNOWN, expected: ABI_V2_COMPLETENESS.UNKNOWN, truncated: false },
  ];

  for (const st of states) {
    const mockExports = makeMockWasmExports({
      v2Writer(memory, _inPtr, _codeLen, outPtr) {
        writeV2Struct(memory, outPtr, {
          gpArgMask: 0b11,
          fpArgMask: 0b11,
          gpPtrMask: 0b1,
          retKind: ABI_RET_KIND.F64,
          flags: 0b111,
          gpArgCount: 2,
          fpArgCount: 2,
          stackFrameBytes: 48,
          insnScanned: 2,
          variadicEvidence: 0x03,
          stackArgBytes: 24,
          retClass: ABI_V2_RET_CLASS.HFA_HVA,
          completenessCode: st.code,
          fpRetMask: 0x07,
          gpRetMask: 0x01,
          totalInsns: 2,
          args: [
            { argClass: ABI_V2_ARG_CLASS.GPR, widthBytes: 8, extKind: 0, regIndex: 0, stackOffset: 0 },
            { argClass: ABI_V2_ARG_CLASS.STACK, widthBytes: 2, extKind: 1, regIndex: 0xFF, stackOffset: 16 },
          ],
        });
        return 1;
      },
    });

    const res = inferArm64Abi(sample, { wasmExports: mockExports });
    assert.equal(res.valid, true);
    assert.equal(res.engine, 'wasm');
    assert.equal(res.abiVersion, 2);
    assert.equal(res.magic, ABI_V2_MAGIC);
    assert.equal(res.version, ABI_V2_VERSION);
    assert.equal(res.size, ABI_V2_HEADER_BYTES + 2 * ABI_V2_ARG_ENTRY_BYTES);
    assert.equal(res.variadicEvidence, 0x03);
    assert.equal(res.stackArgBytes, 24);
    assert.equal(res.retClass, ABI_V2_RET_CLASS.HFA_HVA);
    assert.equal(res.fpRetMask, 0x07);
    assert.equal(res.gpRetMask, 0x01);
    assert.equal(res.totalInsns, 2);
    assert.equal(res.completeness, st.expected);
    assert.equal(res.truncated, st.truncated);
    assert.equal(res.hasFrame, true);
    assert.equal(res.hasThis, true);
    assert.equal(res.hasX8Sret, true);
    assert.equal(res.args.length, 2);
    assert.deepEqual(res.args[1], {
      argClass: ABI_V2_ARG_CLASS.STACK,
      widthBytes: 2,
      extKind: 1,
      regIndex: 0xFF,
      stackOffset: 16,
    });
  }

  // Unknown completeness codes fail closed to 'unknown'
  assert.equal(decodeAbiCompleteness(99), ABI_V2_COMPLETENESS.UNKNOWN);
  assert.equal(decodeAbiCompleteness(-1), ABI_V2_COMPLETENESS.UNKNOWN);
});

test('wasm-abi-scanner falls back to v1 (24B) when v2 is absent or returns invalid header', () => {
  const sample = packArm64([
    0x1E612800, // fadd d0, d0, d1
    0xD65F03C0, // ret
  ]);

  let v1Calls = 0;
  const v1Writer = (memory, _inPtr, _codeLen, outPtr) => {
    v1Calls += 1;
    const dv = new DataView(memory.buffer, outPtr, 24);
    dv.setUint32(0, 0, true);
    dv.setUint32(4, 0b11, true);
    dv.setUint32(8, 0, true);
    dv.setUint8(12, ABI_RET_KIND.F64);
    dv.setUint8(13, 0);
    dv.setUint8(14, 0);
    dv.setUint8(15, 2);
    dv.setUint32(16, 0, true);
    dv.setUint32(20, 2, true);
    return 1;
  };

  // Case 1: v2 absent -> v1 path used with exact v1 shape (no abiVersion property)
  const v1OnlyExports = makeMockWasmExports({ v1Writer });
  const v1Res = inferArm64Abi(sample, { wasmExports: v1OnlyExports });
  assert.equal(v1Calls, 1);
  assert.equal(v1Res.engine, 'wasm');
  assert.equal('abiVersion' in v1Res, false);
  assert.equal(v1Res.fpArgMask, 0b11);
  assert.equal(v1Res.retKind, ABI_RET_KIND.F64);

  // Case 2: v2 exported but writes bad magic -> cleanly falls back to v1
  const badV2Exports = makeMockWasmExports({
    v2Writer(memory, _inPtr, _codeLen, outPtr) {
      writeV2Struct(memory, outPtr, { magic: 0xDEADBEEF });
      return 1;
    },
    v1Writer,
  });
  const fallbackRes = inferArm64Abi(sample, { wasmExports: badV2Exports });
  assert.equal(v1Calls, 2);
  assert.equal(fallbackRes.engine, 'wasm');
  assert.equal('abiVersion' in fallbackRes, false);
  assert.equal(fallbackRes.fpArgMask, 0b11);
  assert.equal(fallbackRes.retKind, ABI_RET_KIND.F64);
});

test('wasm-abi-scanner v2 enforces truncated completeness when input exceeds SCRATCH_CHUNK_MAX', () => {
  const big = new Uint8Array(SCRATCH_CHUNK_MAX + 32);
  const dv = new DataView(big.buffer);
  dv.setUint32(0, 0xD65F03C0, true);

  const mockExports = makeMockWasmExports({
    v2Writer(memory, _inPtr, _codeLen, outPtr) {
      writeV2Struct(memory, outPtr, {
        completenessCode: ABI_V2_COMPLETENESS_CODE.EXACT,
        insnScanned: 4096,
      });
      return 1;
    },
  });

  const res = inferArm64Abi(big, { wasmExports: mockExports });
  assert.equal(res.valid, true);
  assert.equal(res.engine, 'wasm');
  assert.equal(res.truncated, true);
  assert.equal(res.completeness, ABI_V2_COMPLETENESS.TRUNCATED);
});

test('PR #9993: new complex spellings and named aggregate ABI agree in JS and source-built WASM', () => {
  const loaded = loadWasmExports();
  const classifier = findWasmClassifierExport(loaded.exports);
  assert.ok(classifier, 'integrated classifier required');
  const members = t => [0,1].map(i=>({type:t,bits:64,bytes:8,alignment:8,byteOffset:8*i}));
  const namedMembers = t => members(t).map(({type, ...layout}) => ({...layout, name: type}));
  // #9993 B6eaK (PRRT_kwDOTzQT387B6eaK): nested leaves inside inner
  // struct members must reach the HFA check in both engines. Outer
  // members are untyped 8-byte descriptors at offsets 0/8, each holding
  // one 8-byte leaf; leafExtra applies to the second leaf only. A leaf
  // merely named 'enum' is an ordinary FP field (valid control).
  const nestedLeaf = (extra={}) => ({type:'double',bits:64,bytes:8,alignment:8,byteOffset:0,...extra});
  const nestedMembers = (secondLeaf) => [0,1].map(i=>({bits:64,bytes:8,alignment:8,byteOffset:8*i,members:[i===1?secondLeaf:nestedLeaf()]}));
  // #9993 leaf-count allocation: registers are assigned per homogeneous
  // leaf, not per immediate member, in JS and WASM alike (1 outer x2 leaves
  // -> v0,v1; 2 outer x2 leaves -> v0..v3; 5 leaves -> unproven).
  const leafD = (i=0) => ({...nestedLeaf(),byteOffset:i*8});
  const innerOf = (leaves,off,bits) => ({bits,bytes:bits/8,alignment:8,byteOffset:off,members:leaves});
  // #9993: extra must be spread (as in issue-9993-complex-type-names.test.mjs);
  // otherwise vecLeaf(1,{kind:'enum'}) silently drops the kind and the nested
  // HVA enum/integer cases below become plain valid vector leaves (v0,v1 in
  // both engines) instead of the expected partial/unproven result.
  const vecLeaf = (i=0,extra={}) => ({type:'float32x4_t',bits:128,bytes:16,alignment:16,byteOffset:i*16,...extra});
  const intVecLeaf = (i=0) => ({type:'int32x4_t',bits:128,bytes:16,alignment:16,byteOffset:i*16});
  const unnamedVecLeaf = (i=0) => ({bits:128,bytes:16,alignment:16,byteOffset:i*16});
  // #9993 nested HVA guard (see issue-9993-complex-type-names.test.mjs):
  // nested vector lanes under hva:true must not carry an explicit enum /
  // integer kind or a known scalar type/width contradiction; int32x4_t
  // and unnamed shape-proven leaves stay valid. Flat legacy unchanged.
  const nestedHvaMembers = (leaves) => [{bits:256,bytes:32,alignment:16,byteOffset:0,members:leaves}];
  const common = {bits:128,bytes:16,alignment:8};
  const cases = [
    ...['struct complex','Complex','const Complex','Complex const','ns::Complex','std::complex<double>'].map(type=>({type,aggregate:true,members:members('uint64_t'),regs:['x0','x1']})),
    {type:'Complex',aggregate:true,hfa:true,members:members('double'),regs:['v0','v1']},
    ...['double _Complex','__complex__ double','__complex double'].map(type=>({type,regs:['v0','v1']})),
    {type:'float _Complex',bits:64,bytes:8,alignment:4,regs:['v0','v1']},
    {type:'double _Complex',bits:64,bytes:8,regs:[],partial:true},
    {type:'double _Complex',hva:true,regs:[],partial:true},
    {type:'struct S',aggregate:true,members:[{...members('uint64_t')[0],type:'union U',members:[members('uint64_t')[0],members('double')[0]]},members('uint64_t')[1]],regs:['x0','x1']},
    {type:'struct S',hfa:true,members:[{...members('double')[0],type:'union U',members:[members('double')[0],members('double')[0]]},members('double')[1]],regs:['v0','v1']},
    {type:'struct S',aggregate:true,members:[{...members('double')[0],type:'union U',members:[members('double')[0],members('double')[0]]},members('double')[1]],regs:['v0','v1']},
    {type:'struct S',hfa:true,members:[{...members('double')[0],type:'union U',members:[members('uint64_t')[0],members('double')[0]]},members('double')[1]],regs:[],partial:true},
    {type:'struct Outer',hfa:true,bits:192,bytes:24,members:[innerOf([leafD(),leafD(1)],0,128),{type:'float32x2_t',bits:64,bytes:8,alignment:8,byteOffset:16}],regs:[],partial:true},
    {type:'double _Complex',members:members('uint64_t'),regs:[],partial:true},
    {type:'double _Complex',members:members('double').map(m=>({...m,kind:'integer'})),regs:[],partial:true},
    {type:'struct Pair',hfa:true,members:namedMembers('uint64_t'),regs:['v0','v1']},
    {type:'struct Pair',hfa:true,members:members('double').map(m=>({...m,kind:'enum'})),regs:[],partial:true},
    {type:'struct Pair',hfa:true,members:members('enum Result'),regs:[],partial:true},
    {type:'struct Outer',hfa:true,members:nestedMembers(nestedLeaf()),regs:['v0','v1']},
    {type:'struct Outer',hfa:true,members:nestedMembers(nestedLeaf({kind:'enum'})),regs:[],partial:true},
    {type:'struct Outer',hfa:true,members:nestedMembers(nestedLeaf({type:'enum Result'})),regs:[],partial:true},
    {type:'struct Outer',hfa:true,members:nestedMembers(nestedLeaf({kind:'enum\fResult'})),regs:[],partial:true},
    {type:'struct Outer',hfa:true,members:nestedMembers(nestedLeaf({kind:'\fconst\fenum Result'})),regs:[],partial:true},
    {type:'struct Outer',hfa:true,members:nestedMembers(nestedLeaf({kind:'enumResult'})),regs:['v0','v1']},
    {type:'struct Outer',hfa:true,members:nestedMembers(nestedLeaf({type:'uint64_t'})),regs:[],partial:true},
    {type:'struct Outer',hfa:true,members:nestedMembers(nestedLeaf({type:'float'})),regs:[],partial:true},
    {type:'struct Outer',hfa:true,members:nestedMembers(nestedLeaf({name:'enum'})),regs:['v0','v1']},
    {type:'struct Outer',hfa:true,members:nestedMembers({name:'enum',bits:64,bytes:8,alignment:8,byteOffset:0}),regs:['v0','v1']},
    {type:'struct Outer',hfa:true,members:[innerOf([leafD(),leafD(1)],0,128)],regs:['v0','v1']},
    {type:'struct Outer',hfa:true,bits:256,bytes:32,members:[innerOf([leafD(),leafD(1)],0,128),innerOf([leafD(),leafD(1)],16,128)],regs:['v0','v1','v2','v3']},
    {type:'struct Outer',hfa:true,bits:256,bytes:32,members:[innerOf([leafD(),leafD(1)],0,128),leafD(2),leafD(3)],regs:['v0','v1','v2','v3']},
    {type:'struct Outer',hfa:true,bits:320,bytes:40,members:[innerOf([0,1,2,3,4].map(i=>leafD(i)),0,320)],regs:[],partial:true},
    {type:'struct Outer',hva:true,bits:256,bytes:32,alignment:16,members:[{bits:256,bytes:32,alignment:16,byteOffset:0,members:[vecLeaf(),vecLeaf(1)]}],regs:['v0','v1']},
    {type:'struct Outer',hva:true,bits:256,bytes:32,alignment:16,members:nestedHvaMembers([intVecLeaf(),intVecLeaf(1)]),regs:['v0','v1']},
    {type:'struct Outer',hva:true,bits:256,bytes:32,alignment:16,members:nestedHvaMembers([unnamedVecLeaf(),unnamedVecLeaf(1)]),regs:['v0','v1']},
    {type:'struct Outer',hva:true,bits:256,bytes:32,alignment:16,members:nestedHvaMembers([vecLeaf(),vecLeaf(1,{kind:'vector'})]),regs:['v0','v1']},
    {type:'struct Outer',hva:true,bits:256,bytes:32,alignment:16,members:nestedHvaMembers([vecLeaf(),vecLeaf(1,{kind:'enum'})]),regs:[],partial:true},
    {type:'struct Outer',hva:true,bits:256,bytes:32,alignment:16,members:nestedHvaMembers([vecLeaf(),vecLeaf(1,{kind:'integer'})]),regs:[],partial:true},
    {type:'struct Outer',hva:true,bits:256,bytes:32,alignment:16,members:nestedHvaMembers([vecLeaf(),{type:'uint64_t',bits:128,bytes:16,alignment:16,byteOffset:16}]),regs:[],partial:true},
    {type:'struct Outer',hva:true,bits:128,bytes:16,alignment:8,members:[{bits:128,bytes:16,alignment:8,byteOffset:0,members:[{type:'double',bits:64,bytes:8,alignment:8,byteOffset:0},{type:'double',bits:64,bytes:8,alignment:8,byteOffset:8}]}],regs:[],partial:true},
    {type:'struct Outer',hfa:true,bits:256,bytes:32,alignment:16,members:[{bits:256,bytes:32,alignment:16,byteOffset:0,members:[vecLeaf(),vecLeaf(1)]}],regs:[],partial:true},
    {type:'struct Outer',hva:true,bits:256,bytes:32,alignment:16,members:[vecLeaf(),vecLeaf(1,{kind:'enum'})],regs:['v0','v1']},
    {type:'double _Complex',members:namedMembers('double'),regs:['v0','v1']},
    {type:'double _Complex',members:namedMembers('uint64_t'),regs:[],partial:true},
    {type:'double _Complex',members:members('double').map(m=>({...m,name:'uint64_t'})),regs:['v0','v1']},
    {type:'double _Complex',members:namedMembers('double').map(m=>({...m,type:''})),regs:[],partial:true}
  ];
  const failures=[];let count=0;
  for (const suite of SUITES) for (const c of cases) for (const operation of ['classifyArguments','classifyCallReturn','classifyFunctionReturn']) {
    const {regs,partial,...t}=c;
    const p={...common,...t};
    // Exercise the same evidence in all three operations, including genuinely
    // layout-less complex returns (do not synthesize members in the test).
    const ret={returnType:p.type,returnBits:p.bits,bits:p.bits,bytes:p.bytes,alignment:p.alignment,
      ...(p.aggregate===true?{aggregate:true}:{}),...(p.hfa===true?{hfa:true}:{}),...(p.hva===true?{hva:true}:{}),
      ...(p.abiClass!==undefined?{returnClass:p.abiClass}:{}),...(p.members!==undefined?{members:p.members}:{}),returnsValue:true};
    const input=operation==='classifyArguments'?{callPrototype:{args:[p]}}:operation==='classifyCallReturn'?{callPrototype:ret}:{functionPrototype:ret};
    const v={id:c.type+':'+operation,operation,input};
    const j=executeJsClassifier(suite.plugin,v),w=executeWasmClassifier(loaded.exports,classifier,suite.target,v);
    const pick=o=>{const a=operation==='classifyArguments'?o.arguments[0]:o;return {regs:a.regs??(a.reg?[a.reg]:[]),partial:!!(a.partial??o.partial)}};
    for (const [side,actual] of [['JS',pick(j)],['WASM',pick(w)]]) {
      count++;
      try{assert.deepEqual(actual,{regs,partial:!!partial})}catch{failures.push({target:suite.target,type:c.type,operation,side,expected:{regs,partial:!!partial},actual})}
    }
  }
  // Parent alignment must survive the mixed top-level members / nested
  // layout spelling; the subsequent argument must retain its ABI position.
  for (const suite of SUITES) {
    const scalar={type:'uint64_t',bits:64,bytes:8};
    const pair={type:'struct AlignedPair',aggregate:true,bits:128,bytes:16,
      members:members('uint64_t'),layout:{alignment:16}};
    const v={id:'nested-parent-alignment-following-argument',operation:'classifyArguments',
      input:{callPrototype:{args:[scalar,pair,scalar]}}};
    const pick=o=>o.arguments.map(a=>a.regs??(a.reg?[a.reg]:[]));
    // PR #10016 / #10066: Clang 18 places a naturally 16-byte aligned
    // pair at x1..x2 on Darwin. AAPCS64 C.8 rounds such a pair to x2..x3.
    // Check the following scalar as well as both halves in each ABI.
    const expected=suite.target==='arm64-darwin'
      ? [['x0'],['x1','x2'],['x3']]
      : [['x0'],['x2','x3'],['x4']];
    for (const [side,actual] of [['JS',executeJsClassifier(suite.plugin,v)],['WASM',executeWasmClassifier(loaded.exports,classifier,suite.target,v)]]) {
      count++;
      try { assert.deepEqual(pick(actual),expected); } catch { failures.push({target:suite.target,id:v.id,side,expected,actual:pick(actual)}); }
    }
  }
  for (const hint of [{}, {returnNonTrivialForCalls:true}, {trivialForCalls:false}, {nonTrivial:true}]) {
    const expectedIndirect=Object.keys(hint).length>0;
    const ret={returnType:'struct Pair',returnBits:128,bytes:16,alignment:8,aggregate:true,hfa:true,members:members('double'),returnsValue:true,...hint};
    for(const operation of ['classifyCallReturn','classifyFunctionReturn']){
      const vector={id:'swift-hfa-nontrivial',operation,input:operation==='classifyCallReturn'?{callPrototype:ret}:{functionPrototype:ret}};
      const pick=o=>({indirect:o.indirect===true,regs:o.regs??(o.reg?[o.reg]:[]),...(o.indirect===true?{hiddenResultPointer:o.hiddenResultPointer}:{})});
      const expected=expectedIndirect?{indirect:true,regs:[],hiddenResultPointer:'x8'}:{indirect:false,regs:['v0','v1']};
      for(const [side,result] of [['JS',executeJsClassifier(DARWIN_SWIFT_ARM64_ABI,vector)],['WASM',executeWasmClassifier(loaded.exports,classifier,'arm64-darwin-swift',vector)]]) {
        count++;
        try{assert.deepEqual(pick(result),expected)}catch{failures.push({id:vector.id,side,hint,operation,expected,actual:pick(result)})}
      }
    }
  }
  const swiftRet={returnType:'struct Pair',returnBits:128,bytes:16,alignment:8,aggregate:true,hfa:true,members:members('double'),returnsValue:true};
  for(const vector of [
    {id:'swift-function-preferred-default-alias',operation:'classifyFunctionReturn',opts:{functionPrototype:swiftRet},input:{prototype:{...swiftRet,returnNonTrivialForCalls:true}}},
    {id:'swift-function-null-masks-default',operation:'classifyFunctionReturn',opts:{functionPrototype:{...swiftRet,returnNonTrivialForCalls:true}},input:{functionPrototype:null,prototype:swiftRet}},
    {id:'swift-call-option-no-value',operation:'classifyCallReturn',opts:{returnsValue:false},input:{callPrototype:{...swiftRet,returnNonTrivialForCalls:true}}},
    {id:'swift-call-proto-no-value',operation:'classifyCallReturn',input:{callPrototype:{...swiftRet,returnsValue:false,returnNonTrivialForCalls:true}}}
  ]){
    const pick=o=>({regs:o.regs??(o.reg?[o.reg]:[]),indirect:o.indirect===true,abiClass:o.abiClass});
    const expected=pick(executeJsClassifier(DARWIN_SWIFT_ARM64_ABI,vector));
    const actual=pick(executeWasmClassifier(loaded.exports,classifier,'arm64-darwin-swift',vector));
    count++;
    try{assert.deepEqual(actual,expected)}catch{failures.push({id:vector.id,expected,actual})}
  }
  console.log('PR9993 integrated ABI checks',count-failures.length,'/',count,JSON.stringify(failures));
  assert.deepEqual(failures,[]);
});
