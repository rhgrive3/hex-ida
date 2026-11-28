import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import vm from 'node:vm';
import { fileURLToPath } from 'node:url';

import { stableDigest } from '../js/core/identity/index.js';
import { OP, VK } from '../js/ir-base.js';
import {
  createRebuildPlan,
  materializeRebuildPlan,
  validateRebuildOutput,
} from '../js/rebuild/index.js';
import {
  INDEPENDENT_ORACLE_RESULT_SCHEMA,
  createRebuildTransaction,
  materializeRebuildTransaction,
  registerCanonicalIndependentOracleProvider,
  validateRebuildTransaction,
} from '../js/rebuild/transaction-v2.js';
import {
  createFormatSafeRebuildTransaction,
  inspectFormatSafeImage,
  validateFormatSafeMutation,
} from '../js/rebuild/format-safe.js';
import { decodeSchema } from '../js/schema.js';
import { SYM, symbolicExecute } from '../js/symbolic/executor.js';
import { TieredWorkerSolverBackend } from '../js/symbolic/solver/tiered-worker-backend.js';
import { SOLVER_STATUS } from '../js/symbolic/solver/result.js';
import { bvSort, BV_COMPARE_OP } from '../js/symbolic/expr/kinds.js';
import {
  createBv,
  createCompare,
  createFreshSymbol,
} from '../js/symbolic/expr/factory.js';
import {
  CLAIM_KIND,
  VERDICT,
  VERIFICATION_QUERY_KIND,
  createVerificationQuery,
} from '../js/symbolic/verify/query.js';
import { verifyConditionalEdgeFeasibility } from '../js/symbolic/verify/edge-feasibility.js';
import { evaluatePattern } from '../js/pattern/index-core.js';
import { diffFunctions } from '../js/diff/index.js';
import { __symmetricWorkspaceInternalsForTests } from '../js/diff/symmetric-workspace-runtime.js';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
vm.runInThisContext(fs.readFileSync(path.join(root, 'js', 'words.js'), 'utf8'), {
  filename: 'js/words.js',
});
const Words = globalThis.Words;
const digest = (bytes) => `bytes:${stableDigest(Array.from(bytes))}`;

// ---------------------------------------------------------------------------
// T6-H1: validateRebuildOutput independentOracle fail-closed
// ---------------------------------------------------------------------------
test('T6-H1: validateRebuildOutput treats failing independentOracle results as failed', async () => {
  const source = Uint8Array.from([0x10, 0x20, 0x30, 0x40]);
  const plan = createRebuildPlan({
    binaryId: 'bin-t6-h1',
    sourceHash: digest(source),
    loaderVersion: 'test',
    operations: [],
  });
  const materialized = await materializeRebuildPlan(plan, source);

  const failingResults = [
    { status: 'failed', reason: 'oracle mismatch' },
    { status: 'invalid' },
    { status: 'error' },
    { ok: false, status: 'passed' },
    { ok: true, status: 'failed' },
    false,
    null,
    undefined,
  ];

  for (const oracleResult of failingResults) {
    const validation = await validateRebuildOutput(plan, materialized, {
      original: source,
      loaderReparse: async () => ({ ok: true }),
      validators: { evidence: async () => ({ ok: true }) },
      independentOracle: async () => oracleResult,
    });
    assert.equal(validation.status, 'invalid', `oracle=${JSON.stringify(oracleResult)} must fail`);
    assert.equal(validation.independentDifferential, 'failed');
    assert.ok(
      validation.failures.some((f) => f.validator === 'independent-differential'),
      `oracle=${JSON.stringify(oracleResult)} must record independent-differential failure`
    );
  }

  for (const okResult of [{ ok: true }, { status: 'passed' }, true]) {
    const validation = await validateRebuildOutput(plan, materialized, {
      original: source,
      loaderReparse: async () => ({ ok: true }),
      validators: { evidence: async () => ({ ok: true }) },
      independentOracle: async () => okResult,
    });
    assert.equal(validation.status, 'valid', `oracle=${JSON.stringify(okResult)} must pass`);
    assert.equal(validation.independentDifferential, 'executed');
  }
});

// ---------------------------------------------------------------------------
// T6-H2: macho-min-version preservationEvidenceValid section mapping
// ---------------------------------------------------------------------------
test('T6-H2: macho-min-version transaction validates preservation evidence and rejects tampered sections', async () => {
  const source = new Uint8Array(
    fs.readFileSync(path.join(root, 'tests/phase12/rebuild/fixtures/vertical-macho-x86_64.o'))
  );
  const inspected = inspectFormatSafeImage(source);
  const tx = createFormatSafeRebuildTransaction({
    binaryId: 'macho-t6-h2',
    source,
    format: inspected.format,
    architecture: inspected.architecture,
    loaderVersion: 'hex-loader:t6-h2:v1',
    mutation: { kind: 'macho-min-version', version: 0x000a0500 },
    requireIndependentOracle: true,
  });
  const materialized = await materializeRebuildTransaction(tx, source);
  const oracle = registerCanonicalIndependentOracleProvider(async ({ transaction, original, output }) => ({
    schemaVersion: INDEPENDENT_ORACLE_RESULT_SCHEMA,
    ok: true,
    status: 'passed',
    oracleIdentity: 'external:t6-h2-oracle',
    oracleVersion: '1',
    oracleSource: 'tests/full-review-track-06.test.mjs',
    sourceDigest: digest(original),
    outputDigest: digest(output),
    format: transaction.format,
    architecture: transaction.architecture,
  }));
  const formatSafeValidator = ({ transaction, original, output }) =>
    validateFormatSafeMutation({ transaction, original, output });
  const validators = {
    'format-invariants': formatSafeValidator,
    layout: formatSafeValidator,
    relocations: formatSafeValidator,
    'branch-ranges': formatSafeValidator,
    unwind: formatSafeValidator,
    'imports-exports': formatSafeValidator,
    'signature-consequence': formatSafeValidator,
  };
  const validation = await validateRebuildTransaction(tx, materialized, {
    original: source,
    loaderReparse: ({ transaction, output }) => ({
      ok: true,
      status: 'passed',
      format: transaction.format,
      architecture: transaction.architecture,
      loaderVersion: transaction.loaderVersion,
      sourceHash: transaction.sourceHash,
      outputHash: digest(output),
    }),
    validators,
    independentOracle: oracle,
  });
  assert.equal(validation.status, 'valid', `unexpected failures: ${JSON.stringify(validation.failures)}`);

  // Tampered impact.sections must fail closed
  const tamperedTx = structuredClone(tx);
  tamperedTx.impact.sections = ['__TEXT.__text'];
  const tamperedValidation = await validateRebuildTransaction(tamperedTx, materialized, {
    original: source,
    loaderReparse: ({ transaction, output }) => ({
      ok: true,
      status: 'passed',
      format: transaction.format,
      architecture: transaction.architecture,
      loaderVersion: transaction.loaderVersion,
      sourceHash: transaction.sourceHash,
      outputHash: digest(output),
    }),
    validators,
    independentOracle: oracle,
  });
  assert.equal(tamperedValidation.status, 'invalid');
});

// ---------------------------------------------------------------------------
// T6-H3: schema.js indexedAccess (LDRSW / SIMD / PRFM)
// ---------------------------------------------------------------------------
test('T6-H3: decodeSchema classifies LDRSW as load and ignores SIMD/PRFM register forms', () => {
  const LDRSW_X0_X1_X2_LSL2 = 0xb8a27820; // ldrsw x0, [x1, x2, lsl #2]
  const LDR_Q0_X1_X2_LSL4 = 0x3ce27820;   // ldr q0, [x1, x2, lsl #4]
  const PRFM_X1_X2 = 0xf8a26820;          // prfm pldl1keep, [x1, x2]
  const STR_W0_X1_X2_LSL2 = 0xb8227820;   // str w0, [x1, x2, lsl #2]
  const LDR_W3_X4_X2_LSL2 = 0xb8627883;   // ldr w3, [x4, x2, lsl #2]

  // Only LDRSW (load) + SIMD + PRFM => no store table should be created
  const resNoStore = decodeSchema(
    [LDRSW_X0_X1_X2_LSL2, LDR_Q0_X1_X2_LSL4, PRFM_X1_X2],
    0x1000n
  );
  assert.equal(resNoStore, null, 'LDRSW/SIMD/PRFM alone must not produce a store-backed schema');

  // LDRSW + real STR on same index register => only STR produces a store table at 0x1004n
  const resWithStore = decodeSchema(
    [LDRSW_X0_X1_X2_LSL2, STR_W0_X1_X2_LSL2],
    0x1000n
  );
  assert.ok(resWithStore?.best, 'LDRSW load + STR store must produce a schema');
  assert.equal(resWithStore.tables.length, 1);
  assert.equal(resWithStore.best.storeAddr, 0x1004n);

  // LDR + STR sanity check
  const resBasic = decodeSchema([LDR_W3_X4_X2_LSL2, STR_W0_X1_X2_LSL2], 0x1000n);
  assert.ok(resBasic?.best);
});

// ---------------------------------------------------------------------------
// T6-M1: words.js PRFUM / PRFM (register) prefetch classification
// ---------------------------------------------------------------------------
test('T6-M1: Words classifies PRFUM and PRFM (register) as KIND.OTHER and prefetch', () => {
  const PRFUM = 0xf8800000;      // prfum pldl1keep, [x0, #0]
  const PRFM_REG = 0xf8a16800;   // prfm pldl1keep, [x0, x1]

  assert.equal(Words.isPrefetchUnscaled(PRFUM), true);
  assert.equal(Words.isPrefetchRegister(PRFM_REG), true);

  assert.equal(Words.classifyWord(PRFUM), Words.KIND.OTHER);
  assert.equal(Words.classifyWord(PRFM_REG), Words.KIND.OTHER);

  const accUnscaled = Words.memoryAccess(PRFUM);
  assert.equal(accUnscaled.prefetch, true);
  assert.equal(accUnscaled.load, false);
  assert.equal(accUnscaled.store, false);

  const accReg = Words.memoryAccess(PRFM_REG);
  assert.equal(accReg.prefetch, true);
  assert.equal(accReg.load, false);
  assert.equal(accReg.store, false);
});

// ---------------------------------------------------------------------------
// T6-M2: symbolic/executor.js SYM.UNKNOWN propagation in binOp & OP.UN
// ---------------------------------------------------------------------------
test('T6-M2: symbolicExecute propagates SYM.UNKNOWN through OP.BIN and OP.UN', () => {
  const unkVal = { kind: VK.UNKNOWN, id: 'v_unk', width: 64 };
  const c1 = { kind: VK.CONST, const: 1n, width: 64 };
  const c0 = { kind: VK.CONST, const: 0n, width: 64 };
  const addDst = { kind: VK.TEMP, id: 't_add', width: 64 };
  const negDst = { kind: VK.TEMP, id: 't_neg', width: 64 };
  const addInst = {
    id: 'i_add',
    op: OP.BIN,
    subop: '+',
    dst: addDst,
    args: [{ value: unkVal }, { value: c1 }],
  };
  const negInst = {
    id: 'i_neg',
    op: OP.UN,
    subop: 'neg',
    dst: negDst,
    args: [{ value: addDst }],
  };
  const retInst = { id: 'i_ret', op: OP.RET, args: [{ value: negDst }] };

  const fnRet = {
    blocks: [{ id: 'B0', insts: [addInst, negInst, retInst] }],
  };
  const resRet = symbolicExecute(fnRet);
  assert.equal(resRet.paths.length, 1);
  assert.equal(resRet.paths[0].status, 'unknown', 'OP.RET of unknown-derived unary/binary value must be unknown');
  assert.equal(resRet.paths[0].returnValue?.kind, SYM.UNKNOWN);

  // OP.CBR on unknown-derived value must also stop as unknown
  const cmpDst = { kind: VK.TEMP, id: 't_cmp', width: 1 };
  const cmpInst = {
    id: 'i_cmp',
    op: OP.CMP,
    cond: '==',
    dst: cmpDst,
    args: [{ value: negDst }, { value: c0 }],
  };
  const cbrInst = {
    id: 'i_cbr',
    op: OP.CBR,
    args: [{ value: cmpDst }],
    trueTarget: 'B1',
    falseTarget: 'B2',
  };
  const fnCbr = {
    blocks: [
      { id: 'B0', insts: [addInst, negInst, cmpInst, cbrInst] },
      { id: 'B1', insts: [{ id: 'i_r1', op: OP.RET, args: [{ value: c1 }] }] },
      { id: 'B2', insts: [{ id: 'i_r2', op: OP.RET, args: [{ value: c0 }] }] },
    ],
  };
  const resCbr = symbolicExecute(fnCbr);
  assert.equal(resCbr.paths.length, 1);
  assert.equal(resCbr.paths[0].status, 'unknown', 'OP.CBR on unknown-derived condition must stop as unknown');
});

// ---------------------------------------------------------------------------
// T6-M3: transaction-v2.js negative relocationBindings sourceOffset fails closed
// ---------------------------------------------------------------------------
test('T6-M3: validateRebuildTransaction rejects negative relocationBindings sourceOffset', async () => {
  const source = Uint8Array.from([0x01, 0x02, 0x03, 0x04]);
  const tx = createRebuildTransaction({
    binaryId: 'bin-t6-m3',
    sourceHash: digest(source),
    format: 'elf',
    architecture: 'arm64',
    loaderVersion: 'test',
    operations: [
      {
        id: 'op-t6-m3',
        offset: 0,
        before: [0x01],
        after: [0x09],
        provenance: { source: 'test' },
      },
    ],
    relocationBindings: [{ sourceOffset: -4, targetOffset: 0, width: 4 }],
  });
  const materialized = await materializeRebuildTransaction(tx, source);
  const validation = await validateRebuildTransaction(tx, materialized, {
    original: source,
    loaderReparse: async () => ({
      ok: true,
      status: 'passed',
      format: tx.format,
      architecture: tx.architecture,
      loaderVersion: tx.loaderVersion,
      sourceHash: tx.sourceHash,
      outputHash: materialized.outputHash,
    }),
  });
  assert.equal(validation.status, 'invalid');
  assert.equal(validation.reason, 'rebuild-v2-materialization-identity-invalid');
});

// ---------------------------------------------------------------------------
// T6-M4: TieredWorkerSolverBackend pre-clone validation, depth check & identity match
// ---------------------------------------------------------------------------
test('T6-M4: TieredWorkerSolverBackend enforces maxExprDepth and clone identity before postMessage', async () => {
  const x = createFreshSymbol(bvSort(32), 'x');
  const eq = createCompare(BV_COMPARE_OP.EQ, x, createBv(32, 1n));
  const query = createVerificationQuery({
    kind: VERIFICATION_QUERY_KIND.CONDITIONAL_EDGE_FEASIBILITY,
    claimKind: CLAIM_KIND.EDGE_INFEASIBLE,
    targetEntity: { fromBlock: 0, toBlock: 1 },
    constraints: [eq],
    assumptions: [],
    bitWidth: 32,
  });

  // 1) maxExprDepth violation rejected before worker dispatch
  let postCount = 0;
  const backendDepth = new TieredWorkerSolverBackend({
    maxExprDepth: 1,
    workerFactory: () => ({
      postMessage() {
        postCount++;
      },
      terminate() {},
      addEventListener() {},
      removeEventListener() {},
    }),
  });
  const depthSession = backendDepth.createSession();
  const depthRes = await depthSession.check(query);
  assert.equal(depthRes.status, SOLVER_STATUS.RESOURCE_LIMIT);
  assert.equal(postCount, 0, 'worker must not be called when depth check fails');
  await depthSession.dispose();

  // 2a) Getter query is rejected pre-clone without invoking getter or worker
  let getterCalls = 0;
  const sneakyQuery = {
    ...query,
    get constraints() {
      getterCalls++;
      return [eq];
    },
  };
  let sneakyPostCount = 0;
  const backendIdentity = new TieredWorkerSolverBackend({
    workerFactory: () => ({
      postMessage() {
        sneakyPostCount++;
      },
      terminate() {},
      addEventListener() {},
      removeEventListener() {},
    }),
  });
  const idSession = backendIdentity.createSession();
  const idRes = await idSession.check(sneakyQuery);
  assert.equal(idRes.status, SOLVER_STATUS.INVALID_QUERY);
  assert.equal(idRes.reason, 'invalid-verification-query-shape');
  assert.equal(getterCalls, 0);
  assert.equal(sneakyPostCount, 0, 'worker must not be called when pre-clone shape check fails');
  await idSession.dispose();

  // 2b) Post-clone identity mismatch is detected and rejected before postMessage
  const origStructuredClone = globalThis.structuredClone;
  let cloneTamperPostCount = 0;
  const altEq = createCompare(BV_COMPARE_OP.EQ, x, createBv(32, 2n));
  const altQuery = createVerificationQuery({
    kind: VERIFICATION_QUERY_KIND.CONDITIONAL_EDGE_FEASIBILITY,
    claimKind: CLAIM_KIND.EDGE_INFEASIBLE,
    targetEntity: { fromBlock: 0, toBlock: 1 },
    constraints: [altEq],
    assumptions: [],
    bitWidth: 32,
  });
  try {
    globalThis.structuredClone = () => origStructuredClone(altQuery);
    const backendTamper = new TieredWorkerSolverBackend({
      workerFactory: () => ({
        postMessage() {
          cloneTamperPostCount++;
        },
        terminate() {},
        addEventListener() {},
        removeEventListener() {},
      }),
    });
    const tamperSession = backendTamper.createSession();
    const tamperRes = await tamperSession.check(query);
    assert.equal(tamperRes.status, SOLVER_STATUS.INVALID_QUERY);
    assert.equal(tamperRes.reason, 'solver-worker-cloned-query-identity-mismatch');
    assert.equal(cloneTamperPostCount, 0, 'worker must not be called on post-clone identity mismatch');
    await tamperSession.dispose();
  } finally {
    globalThis.structuredClone = origStructuredClone;
  }

  // 3) postMessage error reports querySnapshot.queryHash rather than re-reading mutated query.queryHash
  const mutableQuery = structuredClone(query);
  const originalHash = mutableQuery.queryHash;
  const backendPostErr = new TieredWorkerSolverBackend({
    workerFactory: () => ({
      postMessage() {
        mutableQuery.queryHash = 'mutated-hash';
        throw new Error('simulated postMessage failure');
      },
      terminate() {},
      addEventListener() {},
      removeEventListener() {},
    }),
  });
  const postErrSession = backendPostErr.createSession();
  const postErrRes = await postErrSession.check(mutableQuery);
  assert.equal(postErrRes.status, SOLVER_STATUS.PROVIDER_FAILURE);
  assert.equal(postErrRes.queryHash, originalHash);
  await postErrSession.dispose();
});

// ---------------------------------------------------------------------------
// T6-M5: pattern/index-core.js BigInt/Number eq & ne comparison
// ---------------------------------------------------------------------------
test('T6-M5: evaluatePattern compares u64le BigInt and Number integers accurately for eq/ne', () => {
  const bytes = new Uint8Array(12);
  const view = new DataView(bytes.buffer);
  const magic = 9007199254740992n; // 2^53 (exact IEEE-754 integer)
  view.setBigUint64(0, magic, true);
  view.setUint32(8, 0x12345678, true);

  const schema = {
    kind: 'struct',
    name: 'Magic64',
    fields: [
      { name: 'magic', type: { kind: 'primitive', name: 'u64le' } },
      {
        name: 'payload',
        when: {
          op: 'eq',
          left: { op: 'ref', path: 'magic' },
          right: { op: 'const', value: 9007199254740992 },
        },
        type: { kind: 'primitive', name: 'u32le' },
      },
      {
        name: 'skipped',
        when: {
          op: 'ne',
          left: { op: 'ref', path: 'magic' },
          right: { op: 'const', value: 9007199254740992 },
        },
        type: { kind: 'primitive', name: 'u32le' },
      },
    ],
  };

  const out = evaluatePattern(schema, bytes);
  assert.equal(out.value.fields.magic.value, magic);
  assert.equal(out.value.fields.payload.value, 0x12345678);
  assert.equal(out.value.fields.skipped.absent, true);
  assert.equal(out.value.fields.skipped.value, null);

  // Also test knownExpression via staticSize on a constant BigInt == Number conditional
  const elem = {
    kind: 'struct',
    fields: [
      { name: 'a', type: { kind: 'primitive', name: 'u8' } },
      {
        name: 'b',
        when: {
          op: 'eq',
          left: { op: 'const', value: 1n },
          right: { op: 'const', value: 1 },
        },
        type: { kind: 'primitive', name: 'u8' },
      },
    ],
  };
  const arrSchema = {
    kind: 'struct',
    name: 'Arr',
    fields: [{ name: 'items', type: { kind: 'array', count: 2, element: elem } }],
  };
  const arrBytes = new Uint8Array([0x11, 0x12, 0x21, 0x22]);
  const arrOut = evaluatePattern(arrSchema, arrBytes);
  const e1 = arrOut.value.fields.items.expand(1);
  assert.equal(Number(e1.fields.a.value), 0x21);
  assert.equal(Number(e1.fields.b.value), 0x22);
});

// ---------------------------------------------------------------------------
// T6-L1: words.js & schema.js MTE ADDG/SUBG and SUB Xd, SP, #0
// ---------------------------------------------------------------------------
test('T6-L1: ADDG/SUBG excluded from addSubImm and SUB X0, SP, #0 is ARITH not MOVREG', () => {
  const ADDG_X0_SP_0_0 = 0x918003e0; // addg x0, sp, #0, #0
  const SUB_X0_SP_0 = 0xd10003e0;    // sub x0, sp, #0
  const ADD_X0_SP_0 = 0x910003e0;    // add x0, sp, #0 (architectural mov)

  assert.equal(Words.classifyWord(ADDG_X0_SP_0_0), Words.KIND.OTHER);
  assert.equal(Words.classifyWord(SUB_X0_SP_0), Words.KIND.ARITH);
  assert.equal(Words.classifyWord(ADD_X0_SP_0), Words.KIND.MOVREG);

  // schema.js must not treat ADDG as an immediate-delta base update
  const STR_W0_X1_X2_LSL2 = 0xb8227820;
  const LDR_W3_X4_X2_LSL2 = 0xb8627883;
  const res = decodeSchema([ADDG_X0_SP_0_0, LDR_W3_X4_X2_LSL2, STR_W0_X1_X2_LSL2], 0x1000n);
  assert.ok(res?.best);
});

// ---------------------------------------------------------------------------
// T6-L2: edge-feasibility.js precondition translation status downgrade
// ---------------------------------------------------------------------------
test('T6-L2: verifyConditionalEdgeFeasibility downgrades translation status from preconditions', async () => {
  const x = createFreshSymbol(bvSort(64), 'arg_x0');
  const edgeCond = createCompare(BV_COMPARE_OP.EQ, x, createBv(64, 1n));

  // Precondition uses a memory value without definition => translates with expression + status='unsupported'
  const memVal = { kind: VK.MEM, id: 'm1', base: { kind: VK.ARG, reg: 'x0' }, offset: 0, width: 64 };
  const unsupportedPrecond = {
    id: 'i_cmp_mem',
    op: OP.CMP,
    cond: '==',
    args: [{ value: memVal }, { value: { const: 1n } }],
  };

  // Backend returns UNSAT for main query (P ∧ Edge) and SAT for precondition consistency check (P)
  let calls = 0;
  const backend = {
    id: 'test-exact-backend',
    version: '1.0',
    capabilities: Object.freeze({ exact: true, supportsBitvectors: true, supportsArrays: false }),
    createSession() {
      return {
        backend,
        isCancelled: () => false,
        async check(q) {
          calls++;
          if (calls === 1) {
            return {
              status: SOLVER_STATUS.UNSAT,
              queryHash: q.queryHash,
              backendId: 'test-exact-backend',
              backendVersion: '1.0',
              exact: true,
            };
          }
          return {
            status: SOLVER_STATUS.SAT,
            queryHash: q.queryHash,
            backendId: 'test-exact-backend',
            backendVersion: '1.0',
            exact: true,
            model: { arg_x0: 1n },
          };
        },
        dispose() {},
      };
    },
  };

  const res = await verifyConditionalEdgeFeasibility({
    fromBlock: 'B0',
    toBlock: 'B1',
    edgeCondition: edgeCond,
    preconditions: unsupportedPrecond,
    backend,
  });

  // Because precondition translation status was 'unsupported', proof eligibility must reject VERDICT.PROVED
  assert.equal(res.verdict, VERDICT.UNKNOWN);
  assert.notEqual(res.reasonCode, 'inconsistent-preconditions');
});

// ---------------------------------------------------------------------------
// T6-L3: diff/index.js & symmetric-workspace-runtime.js BigInt address sort
// ---------------------------------------------------------------------------
test('T6-L3: diffFunctions and demoteIncompleteAbsenceClaims sort hex string addresses numerically', () => {
  const left = [
    { address: '0x1000', name: 'fn_1000', instructions: [{ op: 'nop' }] },
    { address: '0x200', name: 'fn_200', instructions: [{ op: 'nop' }] },
  ];
  const right = [];
  const diff = diffFunctions(left, right);
  const changeAddrs = diff.changes.map((item) => item.before.address);
  assert.deepEqual(
    changeAddrs,
    [0x200n, 0x1000n],
    '0x200 must sort before 0x1000 numerically in diff.changes'
  );

  const { demoteIncompleteAbsenceClaims } = __symmetricWorkspaceInternalsForTests;
  const demoted = demoteIncompleteAbsenceClaims(
    {
      matches: [],
      new: [
        { before: null, after: { address: '0x1000', name: 'a' } },
        { before: null, after: { address: '0x200', name: 'b' } },
      ],
      deleted: [],
      changes: [],
    },
    {
      left: { complete: false, reason: 'budget' },
      right: { complete: true },
    }
  );
  const demotedAddrs = demoted.changes.map((c) => c.after?.address ?? c.before?.address);
  assert.deepEqual(
    demotedAddrs,
    ['0x200', '0x1000'],
    'demoted changes must sort 0x200 before 0x1000 numerically'
  );
});
