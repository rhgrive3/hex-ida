import assert from 'node:assert/strict';
import fs from 'node:fs';
import { test } from 'node:test';
import { AAPCS64_ABI, DARWIN_ARM64_ABI } from '../../js/targets/abi/index.js';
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

function loadWasmExports() {
  const wasmPath = process.env.HEX_TEST_STANDALONE_WASM;
  if (wasmPath) {
    const bytes = fs.readFileSync(wasmPath);
    const mod = new WebAssembly.Module(bytes);
    const inst = new WebAssembly.Instance(mod, {});
    return inst.exports;
  }
  try {
    return getHexEngineExports();
  } catch {
    return null;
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
    assert.ok(inPtr && outPtr, `WASM scratch allocation failed for ${targetName}:${vector.id}`);
    new Uint8Array(exportsObj.memory.buffer, inPtr, encoded.length).set(encoded);
    const written = classifierExport.fn(inPtr, encoded.length, outPtr, outCap) >>> 0;
    assert.ok(written > 0 && written <= outCap, `WASM classifier returned invalid length ${written} for ${targetName}:${vector.id}`);
    const outText = new TextDecoder().decode(new Uint8Array(exportsObj.memory.buffer, outPtr, written));
    exportsObj.hex_engine_scratch_reset();
    return JSON.parse(outText);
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

test('WASM === JS 166/166 conformance when WASM ABI classifier export is present', () => {
  const wasmExports = loadWasmExports();
  const classifierExport = findWasmClassifierExport(wasmExports);

  if (!classifierExport) {
    // Phase 3 C++ classifier WASM export not yet present in bundled hex_engine.wasm.
    // Verify v1 scanner export remains present and matches JS on real ARM64 code.
    if (wasmExports && typeof wasmExports.hex_infer_arm64_abi === 'function') {
      const sample = packArm64([
        0xA9BF7BFD, // stp x29, x30, [sp, #-16]!
        0xD10083FF, // sub sp, sp, #32
        0x1E612800, // fadd d0, d0, d1
        0xD65F03C0, // ret
      ]);
      const wasmRes = inferArm64Abi(sample, { wasmExports });
      const jsRes = inferArm64Abi(sample, { engine: 'js' });
      assert.equal(wasmRes.engine, 'wasm');
      assert.equal(jsRes.engine, 'js');
      if (wasmRes.abiVersion === 2) {
        assert.equal(wasmRes.magic, ABI_V2_MAGIC);
        assert.equal(wasmRes.version, ABI_V2_VERSION);
        assert.equal(wasmRes.size, ABI_V2_HEADER_BYTES);
        assert.equal(wasmRes.completeness, ABI_V2_COMPLETENESS.EXACT);
        assert.equal(wasmRes.retClass, ABI_V2_RET_CLASS.FP_SCALAR);
        assert.equal(wasmRes.fpRetMask, 1);
        for (const key of [
          'valid', 'gpArgMask', 'fpArgMask', 'gpPtrMask',
          'gpArgCount', 'fpArgCount', 'retKind',
          'hasFrame', 'hasThis', 'hasX8Sret',
          'stackFrameBytes', 'insnScanned', 'truncated', 'unsupportedArch',
        ]) {
          assert.equal(wasmRes[key], jsRes[key], `v2 WASM field ${key} must match JS parity`);
        }
      } else {
        const { engine: _we, ...wRest } = wasmRes;
        const { engine: _je, ...jRest } = jsRes;
        assert.deepEqual(wRest, jRest);
      }
    }
    return;
  }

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
