import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { parseGoal, matchField } from '../js/goals.js';
import {
  buildStorageConsistentEvidence,
  upgradeMeasuredStorageEvidence,
  buildAccessProvenEvidence,
  extractPrecomputedProof,
} from '../js/pinpoint/evidence-build.js';
import { WASM_HELPER_ID } from '../js/analysis/objc-runtime-helpers.js';
import { verifyFieldAccessesBatch } from '../js/pinpoint/verify-adapter.js';
import { CxxMemberIndex } from '../js/analysis/cxx/member-index.js';
import { createCppReceiverEvidence, createCppMemberEvidence } from '../js/analysis/cxx/object-evidence.js';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(HERE, '..');

function arm64Bytes(insns) {
  const buf = new ArrayBuffer(insns.length * 4);
  const view = new DataView(buf);
  for (let i = 0; i < insns.length; i++) view.setUint32(i * 4, insns[i] >>> 0, true);
  return new Uint8Array(buf);
}

function encodeArm64B(fromVa, toVa) {
  const imm26 = Number((toVa - fromVa) >> 2n) & 0x03ffffff;
  return (0x14000000 | imm26) >>> 0;
}

/* ── L1: matchField 語順入れ替え・複数形・略語境界・プロパティ名・D11 exactTier ── */

test('L1 contract: matchField handles word order swap, pluralization, acronym boundaries, property names, and D11 exactTier', () => {
  // 1. Word order swap (reversed 2-word query)
  const swapGoal = parseGoal('timestamp touch');
  const swapMatch = matchField(swapGoal, '_lastTouchTimestamp');
  assert.ok(swapMatch && swapMatch.score > 0, 'word order swap must match _lastTouchTimestamp');
  assert.equal(swapMatch.exact, false);

  // 2. Pluralization (query plural vs singular field name)
  const pluralGoal = parseGoal('retry delays');
  const pluralMatch = matchField(pluralGoal, '_maxRetryDelay');
  assert.ok(pluralMatch && pluralMatch.score > 0, 'pluralized query must match singular field');

  // 3. Acronym boundary (shouldUseIDFV / HTTPRequestURL)
  const acronymGoal = parseGoal('http request url');
  const acronymMatch = matchField(acronymGoal, '_HTTPRequestURL');
  assert.ok(acronymMatch && acronymMatch.score > 0, 'acronym boundary must match _HTTPRequestURL');

  // 4. Property-style name (no leading underscore vs leading underscore)
  const propGoal = parseGoal('cameraPosition');
  const propMatch = matchField(propGoal, '_cameraPosition');
  assert.ok(propMatch && propMatch.exact === true, 'property name must exact-match backing ivar');
  assert.equal(propMatch.exactTier, 'spelling');

  // 5. D11 exact identity tier: 'spelling' vs 'normalized' (case diff / m_, s_, g_ prefix diff)
  const idfvGoal = parseGoal('shouldUseIDFV');
  const idfvSpelling = matchField(idfvGoal, '_shouldUseIDFV');
  const idfvCaseDiff = matchField(idfvGoal, '_shouldUseIdfv');
  assert.equal(idfvSpelling.exact, true);
  assert.equal(idfvSpelling.exactTier, 'spelling');
  assert.equal(idfvCaseDiff.exact, true);
  assert.equal(idfvCaseDiff.exactTier, 'normalized');

  const cbGoal = parseGoal('m_Callback');
  const cbSpelling = matchField(cbGoal, 'm_Callback');
  const cbPrefixDiff = matchField(cbGoal, '_callback');
  assert.equal(cbSpelling.exact, true);
  assert.equal(cbSpelling.exactTier, 'spelling');
  assert.equal(cbPrefixDiff.exact, true);
  assert.equal(cbPrefixDiff.exactTier, 'normalized');
});

/* ── L2: 型クラス中立 storage-consistent & C++ access-proven 統一 ── */

test('L2 contract: storage-consistent is type-class neutral across 8B double, NSDate *, and void *', () => {
  const goal = parseGoal('lastTouchTimestamp');
  const fields = [
    { name: '_tsDouble', size: 8, type: { kind: 'double', bytes: 8 } },
    { name: '_tsObject', size: 8, type: { kind: 'object', name: 'NSDate', bytes: 8 } },
    { name: '_tsPointer', size: 8, type: { kind: 'pointer', bytes: 8 } },
  ];

  const staticEvs = fields.map((f) => buildStorageConsistentEvidence(f, goal));
  for (let i = 0; i < staticEvs.length; i++) {
    assert.ok(staticEvs[i], `storage-consistent must be emitted for ${fields[i].name}`);
    assert.equal(staticEvs[i].code, 'storage-consistent');
    assert.equal(staticEvs[i].strength, staticEvs[0].strength, 'static strength must be identical across type classes');
    assert.equal(staticEvs[i].detail.measured, false);
  }

  // Measured upgrade must also treat all 3 type classes identically at 8 bytes
  const measuredEvs = fields.map((f, idx) => {
    const list = [staticEvs[idx]];
    const upgraded = upgradeMeasuredStorageEvidence(list, f, 8, goal);
    assert.equal(upgraded, true, `measured upgrade must succeed for ${f.name}`);
    return list[0];
  });
  for (let i = 0; i < measuredEvs.length; i++) {
    assert.equal(measuredEvs[i].code, 'storage-consistent');
    assert.equal(measuredEvs[i].strength, measuredEvs[0].strength, 'measured strength must be identical across type classes');
    assert.equal(measuredEvs[i].detail.measured, true);
  }
});

test('L2 contract: C++ named member uses unified access-proven evidence with provenance and proofId', () => {
  const index = new CxxMemberIndex();
  const owner = createCppReceiverEvidence({
    functionId: 'fn_player_tick',
    functionAddress: 0x10000n,
    canonicalValueId: 'arg0',
    receiverRole: 'this',
    classIdentity: { kind: 'named', className: 'PlayerState' },
    nonStaticProof: { rule: 'vtable-slot', isStatic: false },
    abiBinding: { architecture: 'arm64', register: 'x0', argumentIndex: 0 },
    snapshotId: 'binary:test',
    completeness: 'complete',
  });
  const mem = createCppMemberEvidence({
    functionId: owner.functionId,
    receiverDigest: owner.digest,
    snapshotId: owner.snapshotId,
    offsetBytes: 16n,
    sizeBytes: 4,
    category: 'int32',
    typeLabel: 'int32_t',
    rule: 'word-access',
    readCount: 2,
    writeCount: 1,
    memberName: 'healthPoints',
  });
  index.publish({ receiver: owner, members: [mem] });

  const cls = index.classInfo('PlayerState');
  const iv = cls.ivars[0];
  const proof = extractPrecomputedProof(cls, iv, true);
  assert.ok(proof, 'CxxMemberIndex member with accessProven must yield a ProofRecord');
  assert.equal(proof.accessProven, true);
  assert.ok(proof.proofId.startsWith('cxx:'), 'proofId must carry cxx provenance prefix');
  assert.equal(proof.provenance.producer, 'cxx-member-index');
  assert.equal(proof.provenance.language, 'cxx');

  const ev = buildAccessProvenEvidence(proof, { hasIntentMatch: true, anonymous: false, conflict: false });
  assert.ok(ev, 'buildAccessProvenEvidence must emit access-proven');
  assert.equal(ev.code, 'access-proven');
  assert.equal(ev.detail.proofId, proof.proofId);
  assert.equal(ev.detail.provenance.language, 'cxx');

  // Fail-closed when proofId or provenance is missing
  assert.equal(buildAccessProvenEvidence({ accessProven: true, loads: 1, stores: 0 }), null);
});

/* ── L6: WASM_HELPER_ID 1:1 整合 & dataflow 旧テーブル定義 0 件 ── */

test('L6 contract: WASM_HELPER_ID matches cpp HexFieldHelperId enum 1-to-1', () => {
  const hpp = fs.readFileSync(path.join(ROOT, 'cpp/src/analysis/field_access_verifier.hpp'), 'utf8');
  const match = hpp.match(/typedef\s+enum\s+HexFieldHelperId\s*\{([\s\S]*?)\}\s*HexFieldHelperId\s*;/);
  assert.ok(match, 'HexFieldHelperId enum must exist in field_access_verifier.hpp');

  const cppEntries = new Map();
  for (const line of match[1].split('\n')) {
    const m = line.match(/HEX_HELPER_([A-Z0-9_]+)\s*=\s*(\d+)u?/);
    if (m) cppEntries.set(m[1], Number(m[2]));
  }
  assert.ok(cppEntries.size > 0, 'HexFieldHelperId must define enum values');

  const jsKeys = Object.keys(WASM_HELPER_ID).sort();
  const cppKeys = [...cppEntries.keys()].sort();
  assert.deepEqual(jsKeys, cppKeys, 'WASM_HELPER_ID keys must match HexFieldHelperId 1-to-1');
  for (const key of jsKeys) {
    assert.equal(WASM_HELPER_ID[key], cppEntries.get(key), `WASM_HELPER_ID.${key} must equal HEX_HELPER_${key}`);
  }
});

test('L6 contract: legacy duplicate helper tables do not exist in dataflow-legacy.js or dataflow-semantic.js', () => {
  const legacySrc = fs.readFileSync(path.join(ROOT, 'js/dataflow-legacy.js'), 'utf8');
  const semanticSrc = fs.readFileSync(path.join(ROOT, 'js/dataflow-semantic.js'), 'utf8');

  const forbidden = [
    /\bconst\s+PROPERTY_HELPERS\b/,
    /\bconst\s+POINTER_HELPERS\b/,
    /\bconst\s+PROPERTY_HELPER_ABI\b/,
  ];
  for (const re of forbidden) {
    assert.equal(re.test(legacySrc), false, `js/dataflow-legacy.js must not define ${re}`);
    assert.equal(re.test(semanticSrc), false, `js/dataflow-semantic.js must not define ${re}`);
  }
  assert.match(legacySrc, /objc-runtime-helpers\.js/, 'dataflow-legacy.js must import objc-runtime-helpers.js');
  assert.match(semanticSrc, /objc-runtime-helpers\.js/, 'dataflow-semantic.js must import objc-runtime-helpers.js');
});

test('RMW and direct writes share operation names and the sign-mask matcher', () => {
  for (const adapter of ['dataflow-ir.js', 'dataflow-semantic.js']) {
    const src = fs.readFileSync(path.join(ROOT, 'js', adapter), 'utf8');
    assert.match(src, /from ['"]\.\/analysis\/dataflow\/operations\.js['"]/);
    assert.doesNotMatch(src, /function (?:operationName|matchSignMaskClamp|unwrapMov)\b|const (?:BIN_NAME|UN_NAME)\b/);
  }
});

/* ── L7: verify-adapter.js fail-closed & live WASM batch verification ── */

test('L7 contract: verifyFieldAccessesBatch fails closed when WASM is unavailable', async () => {
  const getterBytes = arm64Bytes([0xF9400C00, 0xD65F03C0]); // ldr x0, [x0, #0x18]; ret
  const res = await verifyFieldAccessesBatch(
    [{ offset: 0x18, size: 8, getter: { funcVa: 0x10000n, bytes: getterBytes } }],
    { wasmExports: {} },
  );
  assert.equal(res.verified, false);
  assert.equal(res.failClosed, true);
  assert.equal(res.completeness, 'unsupported');
  assert.equal(res.results.length, 1);
  assert.equal(res.results[0].verified, false);
  assert.equal(res.results[0].completeness, 'unsupported');
});

test('L7 contract: live wasm/hex_engine.wasm verifies ARM64 direct, indexed-ivar, objc_getProperty, objc_setProperty, objc_storeStrong, and x86-64 SysV in one batch', async () => {
  const wasmBytes = fs.readFileSync(path.join(ROOT, 'wasm/hex_engine.wasm'));
  const { instance } = await WebAssembly.instantiate(wasmBytes, {});
  const wasmExports = instance.exports;

  const helperGetProp = 0x20000n;
  const helperSetProp = 0x20010n;
  const helperStoreStrong = 0x20020n;
  const ivarOffVa = 0x30100n;

  // 1. ARM64 direct getter: ldr x0, [x0, #0x18]; ret
  const directGetter = arm64Bytes([0xF9400C00, 0xD65F03C0]);

  // 2. ARM64 indexed-ivar getter at 0x10100:
  //    adrp x8, 0x30000 (delta +0x20000 = 0x20 pages -> immlo=0, immhi=8 -> 0x90000108)
  //    ldrsw x8, [x8, #0x100] (0xB9810108)
  //    ldr x0, [x0, x8] (0xF8686800)
  //    ret (0xD65F03C0)
  const indexedGetter = arm64Bytes([0x90000108, 0xB9810108, 0xF8686800, 0xD65F03C0]);

  // 3. ARM64 objc_getProperty getter at 0x10200:
  //    movz x2, #0x20 (0xD2800402); movz w3, #1 (0x52800023); b helperGetProp
  const getPropGetter = arm64Bytes([
    0xD2800402,
    0x52800023,
    encodeArm64B(0x10208n, helperGetProp),
  ]);

  // 4. ARM64 objc_setProperty setter at 0x10300:
  //    mov x3, x2 (0xAA0203E3); movz x2, #0x20 (0xD2800402); movz w4, #1 (0x52800024); movz w5, #0 (0x52800005); b helperSetProp
  const setPropSetter = arm64Bytes([
    0xAA0203E3,
    0xD2800402,
    0x52800024,
    0x52800005,
    encodeArm64B(0x10310n, helperSetProp),
  ]);

  // 5. ARM64 objc_storeStrong setter at 0x10400:
  //    add x0, x0, #0x30 (0x9100C000); mov x1, x2 (0xAA0203E1); b helperStoreStrong
  const storeStrongSetter = arm64Bytes([
    0x9100C000,
    0xAA0203E1,
    encodeArm64B(0x10408n, helperStoreStrong),
  ]);

  // 6. x86-64 SysV direct getter: mov rax, [rdi + 0x18]; ret
  const x64DirectGetter = new Uint8Array([0x48, 0x8b, 0x47, 0x18, 0xc3]);

  const batchRes = await verifyFieldAccessesBatch(
    [
      { offset: 0x18, size: 8, getter: { funcVa: 0x10000n, bytes: directGetter, arch: 'arm64', callConv: 'darwin-arm64' } },
      { offset: 0x28, size: 8, getter: { funcVa: 0x10100n, bytes: indexedGetter, arch: 'arm64', callConv: 'darwin-arm64' } },
      { offset: 0x20, size: 8, getter: { funcVa: 0x10200n, bytes: getPropGetter, arch: 'arm64', callConv: 'darwin-arm64' } },
      { offset: 0x20, size: 8, setter: { funcVa: 0x10300n, bytes: setPropSetter, arch: 'arm64', callConv: 'darwin-arm64' } },
      { offset: 0x30, size: 8, setter: { funcVa: 0x10400n, bytes: storeStrongSetter, arch: 'arm64', callConv: 'darwin-arm64' } },
      { offset: 0x18, size: 8, getter: { funcVa: 0x10500n, bytes: x64DirectGetter, arch: 'x86_64', callConv: 'sysv' } },
    ],
    {
      wasmExports,
      helperTable: new Map([
        [helperGetProp, WASM_HELPER_ID.OBJC_GET_PROPERTY],
        [helperSetProp, WASM_HELPER_ID.OBJC_SET_PROPERTY],
        [helperStoreStrong, WASM_HELPER_ID.OBJC_STORE_STRONG],
      ]),
      ivarOffsetTable: new Map([[ivarOffVa, 0x28]]),
    },
  );

  assert.equal(batchRes.engine, 'wasm');
  assert.equal(batchRes.failClosed, false);
  assert.equal(batchRes.verifiedCount, 6, `expected all 6 tasks verified, got ${JSON.stringify(batchRes.results, (_, v) => typeof v === "bigint" ? v.toString() : v)}`);

  const [rDirect, rIndexed, rGetProp, rSetProp, rStoreStrong, rX64] = batchRes.results;
  assert.equal(rDirect.getter, true);
  assert.equal(rDirect.via, 'direct');

  assert.equal(rIndexed.getter, true);
  assert.equal(rIndexed.via, 'indexed-ivar');

  assert.equal(rGetProp.getter, true);
  assert.equal(rGetProp.via, 'getProperty');

  assert.equal(rSetProp.setter, true);
  assert.equal(rSetProp.via, 'setProperty');

  assert.equal(rStoreStrong.setter, true);
  assert.equal(rStoreStrong.via, 'storeStrong');

  assert.equal(rX64.getter, true);
  assert.equal(rX64.via, 'direct');
});

test('#10241 ASCII filters preserve escaped pipes, classes and mixed language groups', async () => {
  const { splitTopLevelAlternation, hasMandatoryNonAscii } = await import('../js/analysis/common/regex-source.js');
  assert.deepEqual(splitTopLevelAlternation('a\\|b|[|()]|(?:体力|hp)||攻撃'), ['a\\|b', '[|()]', '(?:体力|hp)', '', '攻撃']);
  for (const source of ['体力', '攻撃力?', '体力(?:値|量)?', '(?:体力|(?:攻撃|守備))']) {
    assert.equal(hasMandatoryNonAscii(source), true, source);
  }
  for (const source of ['hp', '(?:体力|hp)', '力?', '[体力A]', '(?:体力)(?:hp)']) {
    assert.equal(hasMandatoryNonAscii(source), false, source);
  }
});

test('REG-PIN-TOTAL: an aborted accessor batch never starts another backend read', async () => {
  const controller = new AbortController();
  const reads = [];
  const candidates = [0x1000n, 0x2000n].map(addr => ({ addr, offset: 8, size: 4 }));
  await assert.rejects(verifyFieldAccessesBatch(candidates, {
    signal: controller.signal,
    readBytes: async addr => {
      reads.push(addr);
      controller.abort('total-budget-exceeded');
      return arm64Bytes([0xb9400800, 0xd65f03c0]);
    },
  }), { name: 'AbortError' });
  assert.deepEqual(reads, [0x1000n]);
});

test('REG-PIN-BACKEND: abort during a null read prevents fallback analysis, even for tail thunks', async () => {
  for (const result of [null, arm64Bytes([0x14000004])]) {
    const controller = new AbortController();
    let reads = 0, analyses = 0, received;
    await assert.rejects(verifyFieldAccessesBatch([{ addr: 0x1000n, offset: 8, size: 4 }], {
      signal: controller.signal,
      readBytes: async (_addr, _len, opts) => {
        ++reads;
        received = opts?.signal;
        controller.abort('cancel');
        return result;
      },
      analyze: async () => { ++analyses; return null; },
    }), { name: 'AbortError' });
    assert.equal(reads, 1);
    assert.equal(analyses, 0);
    assert.equal(received, controller.signal);
  }
});
