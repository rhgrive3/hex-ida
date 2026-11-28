import test from 'node:test';
import assert from 'node:assert/strict';

import { stableDigest } from '../js/core/identity/index.js';
import {
  createFormatSafeRebuildTransaction,
  validateFormatSafeMutation,
} from '../js/rebuild/format-safe.js';
import {
  createRebuildTransaction,
  materializeRebuildTransaction,
  registerCanonicalIndependentOracleProvider,
  validateRebuildTransaction,
} from '../js/rebuild/transaction-v2.js';
import { explain } from '../js/arm64.js';
import { TieredBvBackend } from '../js/symbolic/solver/tiered-backend.js';
import { SOLVER_STATUS } from '../js/symbolic/solver/result.js';
import {
  CLAIM_KIND,
  VERIFICATION_QUERY_KIND,
  createVerificationQuery,
} from '../js/symbolic/verify/query.js';
import {
  bvSort,
  createBv,
  createCompare,
  createFreshSymbol,
} from '../js/symbolic/expr/index.js';
import { OP } from '../js/ir-base.js';
import { classifyOpSupport, TRANSLATION_STATUS } from '../js/symbolic/translate/support-matrix.js';
import { lowerScalarInstruction } from '../js/symbolic/translate/scalar.js';
import {
  typeCheckPattern,
  evaluatePattern,
  evaluatePatternAsync,
} from '../js/pattern/index-core.js';
import { decodeSchema } from '../js/schema.js';
import { createSymbolicEvidence } from '../js/symbolic/evidence/symbolic-evidence.js';
import { verifyPatchEquivalence } from '../js/symbolic/verify/patch.js';
import { ExhaustiveBvBackend } from '../js/symbolic/solver/exhaustive-backend.js';

const bytesDigest = (bytes) => `bytes:${stableDigest(Array.from(bytes))}`;

/**
 * Build a minimal valid 64-bit little-endian Mach-O binary with 2 segments:
 *   - __TEXT (2 sections: __text at 0x200 size 16, __stubs at 0x220 size 16)
 *   - __DATA (1 section: __data at 0x240 size 16)
 * Total sections = 3, __TEXT segment sectionCount = 2.
 */
function buildTwoSegmentMachO64() {
  const buf = new ArrayBuffer(0x300);
  const bytes = new Uint8Array(buf);
  const view = new DataView(buf);

  const writeCString = (offset, text) => {
    for (let i = 0; i < text.length; i += 1) bytes[offset + i] = text.charCodeAt(i);
  };

  // mach_header_64 (32 bytes)
  view.setUint32(0, 0xfeedfacf, true); // MH_MAGIC_64
  view.setUint32(4, 0x01000007, true); // CPU_TYPE_X86_64
  view.setUint32(8, 0, true);          // cpusubtype
  view.setUint32(12, 2, true);         // MH_EXECUTE
  view.setUint32(16, 3, true);         // ncmds = 3
  const cmd1Size = 72 + 2 * 80;        // LC_SEGMENT_64 (__TEXT) + 2 sections = 232
  const cmd2Size = 72 + 1 * 80;        // LC_SEGMENT_64 (__DATA) + 1 section  = 152
  const cmd3Size = 16;                 // LC_VERSION_MIN_MACOSX = 16
  view.setUint32(20, cmd1Size + cmd2Size + cmd3Size, true); // sizeofcmds = 400
  view.setUint32(24, 0, true);         // flags
  view.setUint32(28, 0, true);         // reserved

  // Command 1: LC_SEGMENT_64 __TEXT at offset 32
  let off = 32;
  view.setUint32(off + 0, 0x19, true); // LC_SEGMENT_64
  view.setUint32(off + 4, cmd1Size, true);
  writeCString(off + 8, '__TEXT');
  view.setBigUint64(off + 24, 0x100000000n, true); // vmaddr
  view.setBigUint64(off + 32, 0x240n, true);       // vmsize
  view.setBigUint64(off + 40, 0n, true);           // fileoff
  view.setBigUint64(off + 48, 0x240n, true);       // filesize
  view.setUint32(off + 56, 5, true);               // maxprot
  view.setUint32(off + 60, 5, true);               // initprot
  view.setUint32(off + 64, 2, true);               // nsects = 2
  view.setUint32(off + 68, 0, true);               // flags

  // Section 1: __text (offset 0x200, size 16; next section at 0x220 => max size 32)
  let s1 = off + 72;
  writeCString(s1 + 0, '__text');
  writeCString(s1 + 16, '__TEXT');
  view.setBigUint64(s1 + 32, 0x100000200n, true); // addr
  view.setBigUint64(s1 + 40, 16n, true);          // size
  view.setUint32(s1 + 48, 0x200, true);           // offset
  view.setUint32(s1 + 52, 2, true);               // align

  // Section 2: __stubs (offset 0x220, size 16)
  let s2 = s1 + 80;
  writeCString(s2 + 0, '__stubs');
  writeCString(s2 + 16, '__TEXT');
  view.setBigUint64(s2 + 32, 0x100000220n, true); // addr
  view.setBigUint64(s2 + 40, 16n, true);          // size
  view.setUint32(s2 + 48, 0x220, true);           // offset
  view.setUint32(s2 + 52, 2, true);               // align

  // Command 2: LC_SEGMENT_64 __DATA at offset 32 + cmd1Size
  off += cmd1Size;
  view.setUint32(off + 0, 0x19, true); // LC_SEGMENT_64
  view.setUint32(off + 4, cmd2Size, true);
  writeCString(off + 8, '__DATA');
  view.setBigUint64(off + 24, 0x100000240n, true); // vmaddr
  view.setBigUint64(off + 32, 0x40n, true);        // vmsize
  view.setBigUint64(off + 40, 0x240n, true);       // fileoff
  view.setBigUint64(off + 48, 0x40n, true);        // filesize
  view.setUint32(off + 56, 3, true);               // maxprot
  view.setUint32(off + 60, 3, true);               // initprot
  view.setUint32(off + 64, 1, true);               // nsects = 1
  view.setUint32(off + 68, 0, true);               // flags

  // Section 3: __data (offset 0x240, size 16)
  let s3 = off + 72;
  writeCString(s3 + 0, '__data');
  writeCString(s3 + 16, '__DATA');
  view.setBigUint64(s3 + 32, 0x100000240n, true); // addr
  view.setBigUint64(s3 + 40, 16n, true);          // size
  view.setUint32(s3 + 48, 0x240, true);           // offset
  view.setUint32(s3 + 52, 2, true);               // align

  // Command 3: LC_VERSION_MIN_MACOSX (16 bytes)
  off += cmd2Size;
  view.setUint32(off + 0, 0x24, true); // LC_VERSION_MIN_MACOSX
  view.setUint32(off + 4, cmd3Size, true);
  view.setUint32(off + 8, 0x000e0000, true);  // version 14.0.0
  view.setUint32(off + 12, 0x000e0000, true); // sdk 14.0.0

  return bytes;
}

test('N6-1: macho-section-size records segmentSectionCount separately from total outputSectionCount', async () => {
  const source = buildTwoSegmentMachO64();
  const tx = createFormatSafeRebuildTransaction({
    binaryId: 'test:macho64-two-segments',
    source,
    sourceHash: bytesDigest(source),
    format: 'macho',
    architecture: 'x86_64',
    loaderVersion: 'hex-loader:test:v1',
    mutation: { kind: 'macho-section-size', segment: '__TEXT', section: '__text', size: 20 },
  });

  assert.equal(tx.expectedOriginalState.formatSafe.outputSectionCount, 3);
  assert.equal(tx.expectedOriginalState.formatSafe.segmentSectionCount, 2);

  const materialized = await materializeRebuildTransaction(tx, source, { maxOutputBytes: source.length });
  assert.equal(materialized.status, 'materialized');
  const layoutCheck = validateFormatSafeMutation({
    transaction: tx,
    original: source,
    output: materialized.bytes,
  });
  assert.equal(layoutCheck.ok, true);
  assert.equal(layoutCheck.layoutEvidence.sectionCount, 3);
  assert.equal(layoutCheck.layoutEvidence.segment.sectionCount, 2);

  // Verify transaction-v2 accepts the layout evidence when segmentSectionCount (2) != outputSectionCount (3)
  const validation = await validateRebuildTransaction(tx, materialized, {
    original: source,
    loaderReparse: ({ original, output }) => ({
      ok: true,
      status: 'passed',
      format: 'macho',
      architecture: 'x86_64',
      loaderVersion: 'hex-loader:test:v1',
      sourceHash: bytesDigest(original),
      outputHash: bytesDigest(output),
    }),
    independentOracle: registerCanonicalIndependentOracleProvider(({ original, output }) => ({
      schemaVersion: 'hex-rebuild-independent-oracle-result-v1',
      ok: true,
      status: 'passed',
      oracleIdentity: 'llvm-readobj',
      oracleVersion: '18.1.3',
      oracleSource: 'llvm-readobj@sha256:' + 'a'.repeat(64),
      oracleOutputDigest: 'sha256:' + 'b'.repeat(64),
      format: 'macho',
      architecture: 'x86_64',
      sourceDigest: bytesDigest(original),
      outputDigest: bytesDigest(output),
      sourceHash: bytesDigest(original),
      outputHash: bytesDigest(output),
      layoutEvidence: layoutCheck.layoutEvidence,
    })),
    validators: {
      layout: validateFormatSafeMutation,
      'format-invariants': validateFormatSafeMutation,
    },
  });
  assert.equal(validation.status, 'valid', JSON.stringify(validation.failures));
});

test('N6-2: createRebuildTransaction fails closed when requireDiscoveryPreservation is true without binding', () => {
  const source = new Uint8Array(64);
  const op = { kind: 'patch', offset: 0, before: new Uint8Array([0x00]), after: new Uint8Array([0x90]) };
  assert.throws(
    () => createRebuildTransaction({
      binaryId: 'test:discovery-required',
      format: 'elf',
      architecture: 'arm64',
      loaderVersion: 'hex-loader:test:v1',
      sourceHash: bytesDigest(source),
      operations: [op],
      requireDiscoveryPreservation: true,
    }),
    /rebuild-v2-discovery-binding-required/
  );
  assert.throws(
    () => createRebuildTransaction({
      binaryId: 'test:discovery-validator-required',
      format: 'elf',
      architecture: 'arm64',
      loaderVersion: 'hex-loader:test:v1',
      sourceHash: bytesDigest(source),
      operations: [op],
      additionalValidators: ['discovery-preservation'],
    }),
    /rebuild-v2-discovery-binding-required/
  );
});

test('N6-3: executeExternal rejects contradictory ok:true with error/unavailable/unsupported/FAILED status', async () => {
  const source = new Uint8Array(64);
  const op = { kind: 'patch', offset: 0, before: new Uint8Array([0x00]), after: new Uint8Array([0x90]) };
  const tx = createRebuildTransaction({
    binaryId: 'test:external-contradiction',
    format: 'elf',
    architecture: 'arm64',
    loaderVersion: 'hex-loader:test:v1',
    sourceHash: bytesDigest(source),
    operations: [op],
    additionalValidators: ['custom-check'],
  });
  const materialized = await materializeRebuildTransaction(tx, source, { maxOutputBytes: source.length });
  assert.equal(materialized.status, 'materialized');

  for (const badStatus of ['error', 'unavailable', 'unsupported', 'FAILED', 'Invalid']) {
    const res = await validateRebuildTransaction(tx, materialized, {
      original: source,
      loaderReparse: ({ original, output }) => ({
        ok: true,
        status: 'passed',
        format: 'elf',
        architecture: 'arm64',
        loaderVersion: 'hex-loader:test:v1',
        sourceHash: bytesDigest(original),
        outputHash: bytesDigest(output),
      }),
      validators: {
        'custom-check': () => ({ ok: true, status: badStatus }),
      },
    });
    const customEntry = res.validators.find((v) => v.validator === 'custom-check');
    assert.equal(customEntry?.status, 'failed', `status=${badStatus} must fail closed`);
  }
});

test('N6-4: arm64 LOAD_SIZES decodes ldtr*/sttr* widths and signedness accurately', () => {
  assert.match(explain('ldtrb', 'w0, [x1]').pseudo, /uint8/);
  assert.match(explain('ldtrsb', 'x0, [x1]').pseudo, /int8/);
  assert.match(explain('ldtrh', 'w0, [x1]').pseudo, /uint16/);
  assert.match(explain('ldtrsh', 'x0, [x1]').pseudo, /int16/);
  assert.match(explain('ldtrsw', 'x0, [x1]').pseudo, /int32/);
  assert.match(explain('sttrb', 'w0, [x1]').pseudo, /uint8/);
  assert.match(explain('sttrh', 'w0, [x1]').pseudo, /uint16/);
});

test('N6-5: TieredSolverSession rejects TOCTOU queryHash mutation between validation and snapshot', async () => {
  const x = createFreshSymbol(bvSort(8), 'x');
  const q1 = createVerificationQuery({
    kind: VERIFICATION_QUERY_KIND.CONDITIONAL_EDGE_FEASIBILITY,
    claimKind: CLAIM_KIND.EDGE_INFEASIBLE,
    targetEntity: { fromBlock: 0, toBlock: 1 },
    constraints: [createCompare('eq', x, createBv(8, 1n))],
  });
  const q2 = createVerificationQuery({
    kind: VERIFICATION_QUERY_KIND.CONDITIONAL_EDGE_FEASIBILITY,
    claimKind: CLAIM_KIND.EDGE_INFEASIBLE,
    targetEntity: { fromBlock: 0, toBlock: 1 },
    constraints: [createCompare('eq', x, createBv(8, 2n))],
  });

  // Construct a query object that mutates to q2 when cloned after initial validation
  let readCount = 0;
  const mutatingQuery = { ...q1 };
  const backend = new TieredBvBackend();
  const session = backend.createSession();
  const origClone = globalThis.structuredClone;
  globalThis.structuredClone = (value, ...rest) => {
    readCount += 1;
    if (readCount === 1 && value === mutatingQuery) {
      mutatingQuery.queryHash = q2.queryHash;
      return origClone(q2, ...rest);
    }
    return origClone(value, ...rest);
  };
  try {
    const result = await session.check(mutatingQuery);
    assert.equal(result.status, SOLVER_STATUS.INVALID_QUERY);
    assert.equal(result.reason, 'query-snapshot-identity-mismatch');
  } finally {
    globalThis.structuredClone = origClone;
    session.dispose();
  }
});

test('N6-6: scalar OP.CMP normalizes comparison token case/whitespace consistently with support-matrix', () => {
  const a = createFreshSymbol(bvSort(32), 'a');
  const b = createFreshSymbol(bvSort(32), 'b');
  for (const token of ['LT', '  le  ', 'SGT', 'EQ']) {
    const inst = { op: OP.CMP, cond: token, args: [{ value: a }, { value: b }] };
    assert.equal(classifyOpSupport(OP.CMP, inst), TRANSLATION_STATUS.EXACT);
    const expr = lowerScalarInstruction(inst, [a, b], 1);
    assert.equal(expr.kind, 'compare', `token=${token} must lower to compare, got ${expr.kind}:${expr.reason}`);
  }
});

test('N6-7: pattern typeCheckPattern rejects unnamed struct in module and evaluatePattern fails cleanly', async () => {
  const unnamedModuleAst = {
    kind: 'module',
    structs: [{ kind: 'struct', fields: [{ name: 'a', type: { kind: 'primitive', name: 'u8' } }] }],
  };
  assert.throws(() => typeCheckPattern(unnamedModuleAst), /pattern-module-struct-name-required/);
  const fakeCompiled = { patternId: 'p1', ast: unnamedModuleAst };
  assert.throws(() => evaluatePattern(fakeCompiled, new Uint8Array([1])), /pattern-module-root-unknown/);
  await assert.rejects(() => evaluatePatternAsync(fakeCompiled, new Uint8Array([1])), /pattern-module-root-unknown/);
});

test('N6-8: schema.js writesRegister detects LDP second destination register (mem.reg2)', () => {
  // Positive control: BL #0x100 followed directly by indexed STR x0, [x19, x2, lsl #3] attributes fromCall
  // STR x0, [x19, x2, lsl #3]: size=11, 111, V=0, 00, opc=00, 1, Rm=2, opt=011, S=1, 10, Rn=19, Rt=0 -> 0xf8227a60
  const bl = 0x94000040 >>> 0;
  const ldpX1X0 = ((0b1010100101 << 22) | (0 << 15) | (0 << 10) | (31 << 5) | 1) >>> 0;
  const strIdxX0 = 0xf8227a60 >>> 0;
  const ctrl = decodeSchema(new Uint32Array([bl, strIdxX0]), 0x1000n);
  assert.ok(ctrl, 'positive control [BL, indexed STR x0] must decode a schema');
  assert.equal(ctrl.best?.fromCall, true, 'positive control [BL, indexed STR x0] must set best.fromCall = true');
  // With LDP x1, x0, [sp] between BL and STR x0, reg2 (x0) overwrites the return value so best.fromCall must be false
  const killed = decodeSchema(new Uint32Array([bl, ldpX1X0, strIdxX0]), 0x1000n);
  assert.ok(killed, 'killed sequence [BL, LDP x1,x0, indexed STR x0] must still decode schema');
  assert.equal(killed.best?.fromCall, false, 'LDP overwriting x0 via reg2 must clear best.fromCall to false');
});

test('N6-9: negative BigInt formatted as -0x... in Map witnessModel and verifyPatchEquivalence memoryRegions', async () => {
  const ev = createSymbolicEvidence({
    queryKind: 'conditional_edge_feasibility',
    claimKind: 'edge_infeasible',
    proofStatement: 'test negative bigint',
    targetEntities: ['b0'],
    queryHash: 'abc',
    backendId: 'b',
    backendVersion: '1',
    proofAuthority: 'exact',
    solverStatus: 'sat',
    preconditionStatus: 'satisfiable',
    validationStatus: 'validated',
    verdict: 'refuted',
    witnessModel: new Map([['neg', -1n], ['pos', 16n]]),
  });
  assert.equal(ev.witnessModel.neg, '-0x1');
  assert.equal(ev.witnessModel.pos, '0x10');

  const x = createFreshSymbol(bvSort(8), 'x');
  const backend = new ExhaustiveBvBackend();
  const patchRes = await verifyPatchEquivalence({
    originalTarget: x,
    patchedTarget: x,
    memoryRegions: [{ start: -16n, end: 32n }],
    backend,
  });
  assert.equal(patchRes.query.proofScope.memoryRegions[0].start, '-0x10');
  assert.equal(patchRes.query.proofScope.memoryRegions[0].end, '0x20');
});
