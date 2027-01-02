/**
 * Wave 11 ARM64 and x86_64 WASM coverage gate (Lane I4).
 *
 * Verifies under the WASM-first policy after Wave 11 (I1-I3) integration:
 *   1. All 13 real multi-arch binaries x all 40 ARM64 / arm64_32 functions decompile
 *      without error via `_engine: 'auto'`, producing non-empty valid C pseudocode
 *      (balanced syntax, no crashes), non-empty `lines`, and non-empty `sourceMap`.
 *      The default reaches WASM on 36/40; four named ObjC methods must run
 *      in WASM with explicit opt-in (40/40 incl. opt-in).
 *   2. Track the six original targets individually: dispatch uses WASM by
 *      default, the ObjC methods do so with opt-in, and exclusive pairs print named helpers.
 *      - `arm64_32-objc::-[Foo count]`
 *      - `arm64_32-objc::-[Foo setCount:]`
 *      - `arm64_32-objc::-[Foo(Cat) p]`
 *      - `arm64-dispatch-table::copy_word`
 *      - `arm64-semantic-holdout::unsupported_pair_exclusive`
 *      - `arm64-fpsimd-holdout::exclusive_pair`
 *   3. All 3 real x86_64 binaries (`vertical-sysv-amd64.elf`, `vertical-microsoft-x64.exe`,
 *      `vertical-macho-x86_64.o`) `.text` sections succeed 3 / 3 through
 *      `wasmDecompileX86_64Function` (`getWasmCallCount('x86_64_decompile') >= 3`),
 *      independently of the ARM64 fallback policy.
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import test from 'node:test';

import { openBinary } from '../../js/binary/index.js';
import { buildSemanticModel } from '../../js/blocks.js';
import { decompile } from '../../js/decompile.js';
import { buildSampleBinary } from '../../js/sample.js';
import { wasmDecompileX86_64Function } from '../../js/core/hex-engine-bridge.js';
import {
  getFallbackCounts,
  getWasmCallCount,
  resetAllTelemetry,
} from '../../js/core/wasm-telemetry.js';
import { createCapstoneArm64Session } from '../machine-effects/helpers/arm64-capstone-session.mjs';
import { createCapstoneX86Session } from '../phase5/helpers/capstone-session.mjs';

const REAL_CORPUS_SPECS = [
  { id: 'macho-sample-arm64', expectedArch: 'arm64', bytes: buildSampleBinary() },
  { id: 'arm64-semantic-holdout', expectedArch: 'arm64', file: 'tests/scpa/fixtures/arm64-real-byte-semantic-holdout.elf' },
  { id: 'arm64-fpsimd-holdout', expectedArch: 'arm64', file: 'tests/scpa/fixtures/arm64-real-byte-fpsimd-atomic-holdout.elf' },
  { id: 'arm64-threaded-int', expectedArch: 'arm64', file: 'tests/scpa/fixtures/threaded-integer.elf' },
  { id: 'arm64-threaded-mem', expectedArch: 'arm64', file: 'tests/scpa/fixtures/threaded-call-memory.elf' },
  { id: 'arm64-dispatch-table', expectedArch: 'arm64', file: 'tests/scpa/fixtures/dispatch-table.elf' },
  { id: 'arm64-gnu-b-key-cfi', expectedArch: 'arm64', file: 'tests/phase4/binary/fixtures/issue-4255-gnu-b-key-cfi.elf' },
  { id: 'arm64_32-objc', expectedArch: 'arm64_32', file: 'tests/phase12/integration/fixtures/issue-8280-arm64_32-objc.o' },
  { id: 'x86_64-sysv-elf', expectedArch: 'x86_64', file: 'tests/phase5/corpus/fixtures/vertical-sysv-amd64.elf' },
  { id: 'x86_64-pe-exe', expectedArch: 'x86_64', file: 'tests/phase5/corpus/fixtures/vertical-microsoft-x64.exe' },
  { id: 'x86_64-macho-o', expectedArch: 'x86_64', file: 'tests/phase12/rebuild/fixtures/vertical-macho-x86_64.o' },
  { id: 'x86_64-stripped-elf', expectedArch: 'arm64', file: 'tests/fixtures/cxx-dwarf-holdout/holdout.stripped.elf' },
  { id: 'x86-pe-exe', expectedArch: 'x86', file: 'tests/phase12/rebuild/fixtures/vertical-microsoft-x86.exe' },
];

const REAL_X86_64_SPECS = [
  {
    id: 'x86_64-sysv-elf',
    file: 'tests/phase5/corpus/fixtures/vertical-sysv-amd64.elf',
    funcName: 'sysv_text',
    abiId: 0,
  },
  {
    id: 'x86_64-pe-exe',
    file: 'tests/phase5/corpus/fixtures/vertical-microsoft-x64.exe',
    funcName: 'ms_x64_text',
    abiId: 1,
  },
  {
    id: 'x86_64-macho-o',
    file: 'tests/phase12/rebuild/fixtures/vertical-macho-x86_64.o',
    funcName: 'macho_x64_text',
    abiId: 0,
  },
];

const EXPECTED_ARM64_FUNCTION_COUNT = 40;

const EXCLUSIVE_HELPERS = {
  'arm64-semantic-holdout::unsupported_pair_exclusive': ['__hex_ldaxp('],
  'arm64-fpsimd-holdout::exclusive_pair': ['= __hex_ldxr(', '__hex_stxr('],
};

const REQUIRED_WAVE11_FINAL_6_FUNCTIONS = [
  'arm64_32-objc::-[Foo count]',
  'arm64_32-objc::-[Foo setCount:]',
  'arm64_32-objc::-[Foo(Cat) p]',
  'arm64-dispatch-table::copy_word',
  'arm64-semantic-holdout::unsupported_pair_exclusive',
  'arm64-fpsimd-holdout::exclusive_pair',
];

function toAddrKey(value) {
  if (value == null) return null;
  if (typeof value === 'bigint') return `0x${value.toString(16)}`;
  if (typeof value === 'number' && Number.isFinite(value)) {
    return `0x${BigInt(Math.trunc(value)).toString(16)}`;
  }
  return String(value);
}

function normalizeSource(source) {
  if (!source || typeof source !== 'object') return { addresses: [] };
  const addresses = Array.isArray(source.addresses) ? source.addresses.map(toAddrKey) : [];
  return { addresses };
}

function normalizeLines(result) {
  const lines = Array.isArray(result?.lines) ? result.lines : [];
  return lines.map((line) => {
    const out = { text: String(line?.text ?? ''), kind: String(line?.kind ?? '') };
    const addr = line?.addr ?? line?.address;
    if (addr != null) out.addr = toAddrKey(addr);
    out.source = normalizeSource(line?.source);
    return out;
  });
}

function extractPseudocode(result) {
  if (!result) return '';
  if (typeof result.pseudocode === 'string' && result.pseudocode.length > 0) {
    return result.pseudocode;
  }
  if (Array.isArray(result.lines)) {
    return result.lines.map((l) => String(l?.text ?? '')).join('\n');
  }
  return '';
}

function assertValidCPseudocode(code, label) {
  assert.equal(typeof code, 'string', `${label}: pseudocode must be a string`);
  const trimmed = code.trim();
  assert.ok(trimmed.length > 0, `${label}: pseudocode must be non-empty`);
  assert.ok(trimmed.includes('{') && trimmed.includes('}'), `${label}: pseudocode must contain function body braces`);
  assert.ok(!trimmed.includes('[object Object]'), `${label}: pseudocode must not contain [object Object]`);

  let braceDepth = 0;
  let parenDepth = 0;
  let inLineComment = false;
  let inBlockComment = false;
  let quote = null;
  for (let i = 0; i < trimmed.length; i += 1) {
    const ch = trimmed[i];
    const next = i + 1 < trimmed.length ? trimmed[i + 1] : '';
    if (inLineComment) {
      if (ch === '\n') inLineComment = false;
      continue;
    }
    if (inBlockComment) {
      if (ch === '*' && next === '/') {
        inBlockComment = false;
        i += 1;
      }
      continue;
    }
    if (quote) {
      if (ch === '\\') {
        i += 1;
      } else if (ch === quote) {
        quote = null;
      }
      continue;
    }
    if (ch === '/' && next === '/') {
      inLineComment = true;
      i += 1;
      continue;
    }
    if (ch === '/' && next === '*') {
      inBlockComment = true;
      i += 1;
      continue;
    }
    if (ch === '"' || ch === "'") {
      quote = ch;
      continue;
    }
    if (ch === '{') braceDepth += 1;
    else if (ch === '}') braceDepth -= 1;
    else if (ch === '(') parenDepth += 1;
    else if (ch === ')') parenDepth -= 1;
    assert.ok(braceDepth >= 0, `${label}: unmatched closing brace in pseudocode`);
    assert.ok(parenDepth >= 0, `${label}: unmatched closing paren in pseudocode`);
  }
  assert.equal(inBlockComment, false, `${label}: unterminated block comment in pseudocode`);
  assert.equal(quote, null, `${label}: unterminated string/char literal in pseudocode`);
  assert.equal(braceDepth, 0, `${label}: unbalanced braces in pseudocode (depth=${braceDepth})`);
  assert.equal(parenDepth, 0, `${label}: unbalanced parentheses in pseudocode (depth=${parenDepth})`);
}

function normalizeSourceMap(result, normalizedLines) {
  if (Array.isArray(result?.sourceMap)) {
    return result.sourceMap.map((entry) => {
      const normSrc = normalizeSource(entry?.source);
      const addresses = normSrc.addresses.length > 0
        ? normSrc.addresses
        : (entry?.address != null || entry?.addr != null
            ? [toAddrKey(entry.address ?? entry.addr)]
            : []);
      const startLine = entry?.outputStartLine ?? entry?.line ?? entry?.lineNo ?? entry?.line_no ?? null;
      const endLine = entry?.outputEndLine ?? startLine;
      return { startLine, endLine, addresses };
    });
  }
  const derived = [];
  for (let i = 0; i < normalizedLines.length; i += 1) {
    const line = normalizedLines[i];
    const addrs = line.source?.addresses?.length
      ? line.source.addresses
      : (line.addr ? [line.addr] : []);
    if (addrs.length > 0) {
      derived.push({
        startLine: i + 1,
        endLine: i + 1,
        addresses: addrs,
      });
    }
  }
  return derived;
}

function resolveExecutableSection(img) {
  const sections = img.sections || [];
  return sections.find((s) => s.perms?.execute && Number(s.fileSize ?? s.size ?? 0n) > 0)
    || sections.find((s) => /\.text|__text/i.test(s.name || '') && Number(s.fileSize ?? s.size ?? 0n) > 0)
    || null;
}

function decodeArm64Section(img, sec, arm64Cs) {
  const baseAddr = BigInt(sec.address ?? sec.va ?? 0n);
  const fileOff = Number(sec.fileOffset ?? sec.offset ?? 0n);
  const fileLen = Number(sec.fileSize ?? sec.size ?? 0n);
  const rawBytes = img.bytes?.subarray(fileOff, fileOff + fileLen);
  if (!rawBytes || rawBytes.length === 0) return [];

  const dv = new DataView(rawBytes.buffer, rawBytes.byteOffset, rawBytes.byteLength);
  return arm64Cs.decode(rawBytes, baseAddr).map((ins, idx) => {
    const relOff = Number(ins.address - baseAddr);
    const word = relOff >= 0 && relOff + 4 <= rawBytes.length ? dv.getUint32(relOff, true) : 0;
    const insBytes = relOff >= 0 && relOff + ins.size <= rawBytes.length
      ? rawBytes.subarray(relOff, relOff + ins.size)
      : new Uint8Array(0);
    const mn = String(ins.mnemonic || '').toLowerCase();
    const opStr = String(ins.opStr || '');
    return {
      row: idx,
      address: BigInt(ins.address),
      size: Number(ins.size || 4),
      length: Number(ins.size || 4),
      mn,
      mnemonic: mn,
      ops: opStr,
      opStr,
      word,
      rawBytes: insBytes,
    };
  });
}

function extractFunctionsFromSection(img, sec, decoded) {
  if (!decoded.length) return [];
  const baseAddr = BigInt(sec.address ?? sec.va ?? 0n);
  const secEnd = baseAddr + BigInt(Number(sec.fileSize ?? sec.size ?? 0n));

  const seeds = (img.functionSeeds || img.functions || [])
    .map((f) => ({
      name: f.name || `sub_${BigInt(f.address).toString(16)}`,
      address: BigInt(f.address),
    }))
    .filter((f) => f.address >= baseAddr && f.address < secEnd)
    .sort((a, b) => (a.address < b.address ? -1 : a.address > b.address ? 1 : 0));

  const uniqueSeeds = [];
  for (const s of seeds) {
    if (!uniqueSeeds.length || uniqueSeeds[uniqueSeeds.length - 1].address !== s.address) {
      uniqueSeeds.push(s);
    }
  }
  if (!uniqueSeeds.length) {
    uniqueSeeds.push({ name: `sub_${baseAddr.toString(16)}`, address: baseAddr });
  }

  const out = [];
  for (let i = 0; i < uniqueSeeds.length; i += 1) {
    const startAddr = uniqueSeeds[i].address;
    const endAddr = i + 1 < uniqueSeeds.length ? uniqueSeeds[i + 1].address : secEnd;
    const slice = decoded.filter((ins) => ins.address >= startAddr && ins.address < endAddr);
    if (slice.length > 0) {
      out.push({
        name: uniqueSeeds[i].name,
        address: startAddr,
        insns: slice.map((ins, row) => ({ ...ins, row })),
      });
    }
  }
  return out;
}

function buildFunctionDecompileInputs(fn) {
  const addrToRow = new Map(fn.insns.map((ins, idx) => [ins.address, idx]));
  const rowOfAddress = (a) => addrToRow.get(BigInt(a)) ?? null;
  const model = buildSemanticModel(fn.insns, {
    startRow: 0,
    endRow: fn.insns.length - 1,
    rowOfAddress,
    symbolFor: () => null,
    name: fn.name,
  });
  const baseOpts = {
    addr: fn.address,
    name: fn.name,
    rowOfAddress,
    beginner: false,
  };
  return { model, baseOpts };
}

// ---------------------------------------------------------------------------
// 1. 13 real binaries x all 40 ARM64 / arm64_32 functions:
//    WASM-first valid C output, with exact allowed fallback identities.
// ---------------------------------------------------------------------------
test('Wave 11 ARM64 gate: 40/40 functions produce valid C and use WASM including explicit ObjC opt-in', async (t) => {
  const arm64Cs = await createCapstoneArm64Session();
  try {
    resetAllTelemetry();

    let totalArm64Functions = 0;
    const seenFunctionKeys = new Set();
    const wasmDecompiledKeys = new Set();
    const nonWasmFunctionKeys = [];

    for (const spec of REAL_CORPUS_SPECS) {
      const bytes = spec.bytes || new Uint8Array(fs.readFileSync(spec.file));
      const img = openBinary(bytes, { strings: true, _engine: 'auto' });
      if (img.arch !== 'arm64' && img.arch !== 'arm64_32') continue;

      const sec = resolveExecutableSection(img);
      if (!sec) continue;
      const decoded = decodeArm64Section(img, sec, arm64Cs);
      const fns = extractFunctionsFromSection(img, sec, decoded);

      for (const fn of fns) {
        totalArm64Functions += 1;
        const fnKey = `${spec.id}::${fn.name}`;
        const label = `${fnKey}(${fn.insns.length})`;
        seenFunctionKeys.add(fnKey);

        const { model, baseOpts } = buildFunctionDecompileInputs(fn);

        const beforeWasm = getWasmCallCount('decompile');
        const wasmRes = decompile(model, { ...baseOpts, _engine: 'auto' });
        const afterWasm = getWasmCallCount('decompile');
        if (afterWasm > beforeWasm) {
          wasmDecompiledKeys.add(fnKey);
        } else {
          nonWasmFunctionKeys.push(fnKey);
        }

        assert.ok(wasmRes && typeof wasmRes === 'object', `${label}: decompile must return result object`);
        const wasmCode = extractPseudocode(wasmRes);
        assertValidCPseudocode(wasmCode, label);
        const exclusives = EXCLUSIVE_HELPERS[fnKey];
        if (exclusives) {
          for (const helper of exclusives) assert.ok(wasmCode.includes(helper), `${label}: must show ${helper}\n${wasmCode}`);
          assert.match(wasmCode, /unresolved:/, `${label}: must say that exclusives are not modeled`);
          if (fnKey === 'arm64-semantic-holdout::unsupported_pair_exclusive') {
            // The unmodeled helper's result must still reach the return,
            // even when a local preserves the original result conversion.
            assert.equal(wasmCode.match(/\b__hex_ldaxp\s*\(/g)?.length,1,label);
            assert.match(wasmCode, /(?:return __hex_ldaxp\([^;]+;|\b([A-Za-z_]\w*)\s*=\s*__hex_ldaxp\([^;]+;\s*return \1;)/,label);
          }
        }
        if (fnKey === 'arm64_32-objc::-[Foo value]') {
          assert.equal(fn.address, 0n, 'the real ObjC name replaces ltmp0 at the same entry');
          assert.match(wasmCode, /-\[Foo value\]/, 'default output preserves the ObjC method identity');
          assert.match(wasmCode, /\breturn\s+(?:42|0x2a)\s*;/);
        }

        const wasmLines = normalizeLines(wasmRes);
        assert.ok(wasmLines.length > 0, `${label}: lines must be non-empty`);

        const wasmMap = normalizeSourceMap(wasmRes, wasmLines).filter((e) => e.addresses.length > 0);
        assert.ok(wasmMap.length > 0, `${label}: sourceMap must be non-empty`);
        for (let mi = 0; mi < wasmMap.length; mi += 1) {
          assert.ok(
            typeof wasmMap[mi].startLine === 'number' && wasmMap[mi].startLine >= 1,
            `${label}: sourceMap[${mi}] startLine must be >= 1`,
          );
          assert.ok(
            wasmMap[mi].addresses.length > 0,
            `${label}: sourceMap[${mi}] addresses must be non-empty`,
          );
        }
      }
    }

    const totalWasmDecompiles = getWasmCallCount('decompile');
    const missingFromCorpus = REQUIRED_WAVE11_FINAL_6_FUNCTIONS.filter((k) => !seenFunctionKeys.has(k));
    const missingFromWasm = REQUIRED_WAVE11_FINAL_6_FUNCTIONS.filter((k) => !wasmDecompiledKeys.has(k));

    t.diagnostic(JSON.stringify({
      binariesScanned: REAL_CORPUS_SPECS.length,
      totalArm64Functions,
      totalWasmDecompiles,
      coveragePct: totalArm64Functions > 0
        ? Number(((totalWasmDecompiles / totalArm64Functions) * 100).toFixed(2))
        : 0,
      nonWasmFunctionKeys,
      final6Status: REQUIRED_WAVE11_FINAL_6_FUNCTIONS.map((k) => ({
        fn: k,
        seen: seenFunctionKeys.has(k),
        wasm: wasmDecompiledKeys.has(k),
      })),
      fallbacks: getFallbackCounts(),
    }));

    assert.equal(
      totalArm64Functions,
      EXPECTED_ARM64_FUNCTION_COUNT,
      `Expected ${EXPECTED_ARM64_FUNCTION_COUNT} ARM64/arm64_32 functions across ${REAL_CORPUS_SPECS.length} binaries, got ${totalArm64Functions}`,
    );
    assert.deepEqual(
      missingFromCorpus,
      [],
      `Required Wave 11 final-6 functions missing from corpus: ${missingFromCorpus.join(', ')}`,
    );
    // PR #9987 IR v2 fail-closed contracts:
    // - PR #10160 (REG-DISPLAY-UNMODELED): the 2 load/store-exclusive functions used
    //   to reject with wasm_status_4. Display now prints each exclusive as a named
    //   __hex_* helper with a note; recompile output still rejects them. The names
    //   are checked per function above, so none can be dropped silently.
    // - 4 ObjC method names require allowGeneralObjcWasm: true under IR v2
    //   (default mode -> unsupported_objc_name). The named function at VA 0
    //   is -[Foo value], not Clang's raw same-address ltmp0 section alias.
    const EXPECTED_DEFAULT_OBJC_FALLBACK = [
      'arm64_32-objc::-[Foo value]',
      'arm64_32-objc::-[Foo count]',
      'arm64_32-objc::-[Foo setCount:]',
      'arm64_32-objc::-[Foo(Cat) p]',
    ];
    const expectedNonWasm = [...EXPECTED_DEFAULT_OBJC_FALLBACK].sort();
    assert.deepEqual(
      [...nonWasmFunctionKeys].sort(),
      expectedNonWasm,
      `Unexpected non-WASM functions: ${nonWasmFunctionKeys.join(', ') || 'none'}`,
    );
    assert.equal(
      totalWasmDecompiles,
      totalArm64Functions - expectedNonWasm.length,
      `Expected ${totalArm64Functions - expectedNonWasm.length} WASM decompiles, got ${totalWasmDecompiles}`,
    );
    assert.equal(wasmDecompiledKeys.size, totalArm64Functions - expectedNonWasm.length);
    assert.ok(wasmDecompiledKeys.has('arm64-dispatch-table::copy_word'), 'arm64-dispatch-table::copy_word must execute in WASM');
    const fbCounts = getFallbackCounts();
    assert.equal(fbCounts['decompile:wasm_status_4'] || 0, 0);
    assert.equal(fbCounts['decompile:unsupported_objc_name'] || 0, EXPECTED_DEFAULT_OBJC_FALLBACK.length);
    // Verify the same four arm64_32-objc methods execute via WASM with opt-in.
    const objcSpec = REAL_CORPUS_SPECS.find((sp) => sp.id === 'arm64_32-objc');
    const objcImg = openBinary(new Uint8Array(fs.readFileSync(objcSpec.file)), { strings: true, _engine: 'auto' });
    const objcSec = resolveExecutableSection(objcImg);
    const objcDecoded = decodeArm64Section(objcImg, objcSec, arm64Cs);
    const objcFns = extractFunctionsFromSection(objcImg, objcSec, objcDecoded);
    const wasmOptInKeys = [];
    for (const fn of objcFns) {
      if (!fn.name.startsWith('-[') && !fn.name.startsWith('+[')) continue;
      const { model, baseOpts } = buildFunctionDecompileInputs(fn);
      const before = getWasmCallCount('decompile');
      const res = decompile(model, { ...baseOpts, _engine: 'auto', allowGeneralObjcWasm: true });
      assert.equal(getWasmCallCount('decompile'), before + 1, `${fn.name} must execute in WASM with allowGeneralObjcWasm: true`);
      const key = `arm64_32-objc::${fn.name}`;
      const code = extractPseudocode(res);
      assertValidCPseudocode(code, `${key}(allowGeneralObjcWasm)`);
      if (fn.name === '-[Foo value]') assert.match(code, /\breturn\s+(?:42|0x2a)\s*;/);
      if (fn.name === '-[Foo(Cat) p]') assert.match(code, /\breturn\s+(?:7|0x7)\s*;/);
      const lines = normalizeLines(res);
      assert.ok(lines.length > 0, `${key}: opt-in lines must be non-empty`);
      assert.ok(
        normalizeSourceMap(res, lines).some((entry) => entry.addresses.length > 0),
        `${key}: opt-in sourceMap must include instruction provenance`,
      );
      wasmOptInKeys.push(key);
    }
    assert.deepEqual(wasmOptInKeys.sort(), [...EXPECTED_DEFAULT_OBJC_FALLBACK].sort());
    assert.equal(getWasmCallCount('decompile'), EXPECTED_ARM64_FUNCTION_COUNT);
  } finally {
    arm64Cs.close();
  }
});

// ---------------------------------------------------------------------------
// 2. 3 real x86_64 binaries .text -> wasmDecompileX86_64Function (3 / 3)
// ---------------------------------------------------------------------------
test('Wave 11 x86_64 3/3 gate: all 3 real x86_64 binaries .text decompile via wasmDecompileX86_64Function (x86_64_decompile >= 3)', async (t) => {
  const x86Cs = await createCapstoneX86Session();
  try {
    resetAllTelemetry();

    const results = [];
    for (const spec of REAL_X86_64_SPECS) {
      const fileBytes = new Uint8Array(fs.readFileSync(spec.file));
      const img = openBinary(fileBytes, { strings: true, _engine: 'auto' });
      const sec = resolveExecutableSection(img);
      assert.ok(sec, `${spec.id}: executable .text section must exist`);

      const baseAddr = BigInt(sec.address ?? sec.va ?? 0n);
      const fileOff = Number(sec.fileOffset ?? sec.offset ?? 0n);
      const fileLen = Number(sec.fileSize ?? sec.size ?? 0n);
      const textBytes = img.bytes.subarray(fileOff, fileOff + fileLen);
      assert.ok(textBytes.length > 0, `${spec.id}: .text bytes must be non-empty`);

      const insns = x86Cs.decode(textBytes, baseAddr).map((ins, row) => ({
        ...ins,
        row,
        address: BigInt(ins.address),
        size: Number(ins.length ?? ins.size ?? 1),
        mn: String(ins.mnemonic || '').toLowerCase(),
        ops: String(ins.opStr || ''),
      }));

      const beforeCalls = getWasmCallCount('x86_64_decompile');
      const res = wasmDecompileX86_64Function({
        bytes: textBytes,
        baseAddr,
        funcName: spec.funcName,
        abiId: spec.abiId,
        insns,
      });
      const afterCalls = getWasmCallCount('x86_64_decompile');

      assert.ok(res && typeof res === 'object', `${spec.id}: wasmDecompileX86_64Function must return result object`);
      assert.equal(
        afterCalls - beforeCalls,
        1,
        `${spec.id}: expected x86_64_decompile telemetry to increment by 1`,
      );

      const code = extractPseudocode(res);
      assertValidCPseudocode(code, spec.id);

      const lines = normalizeLines(res);
      assert.ok(lines.length > 0, `${spec.id}: lines array must be non-empty`);

      const srcMap = normalizeSourceMap(res, lines);
      assert.ok(srcMap.length > 0, `${spec.id}: sourceMap must be non-empty`);

      results.push({
        id: spec.id,
        textBytes: textBytes.length,
        lines: lines.length,
        sourceMapEntries: srcMap.length,
      });
    }

    const x86Calls = getWasmCallCount('x86_64_decompile');
    t.diagnostic(JSON.stringify({ x86Calls, results, fallbacks: getFallbackCounts() }));

    assert.equal(results.length, 3, `Expected 3/3 x86_64 binaries to succeed, got ${results.length}`);
    assert.ok(
      x86Calls >= 3,
      `Expected getWasmCallCount('x86_64_decompile') >= 3, got ${x86Calls}`,
    );
  } finally {
    x86Cs.close();
  }
});
