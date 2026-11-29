import test from 'node:test';
import assert from 'node:assert/strict';

import { symbolicExecute, SYM } from '../js/symbolic/executor.js';
import { OP } from '../js/ir-base.js';
import { BitBlastBvBackend } from '../js/symbolic/solver/bitblast-backend.js';
import { ExhaustiveBvBackend } from '../js/symbolic/solver/exhaustive-backend.js';
import { SOLVER_STATUS } from '../js/symbolic/solver/result.js';
import {
  bvSort,
  createBv,
  createCompare,
  createFreshSymbol,
  createUnary,
} from '../js/symbolic/expr/index.js';
import {
  CLAIM_KIND,
  VERIFICATION_QUERY_KIND,
  createVerificationQuery,
} from '../js/symbolic/verify/query.js';
import { decodeSchema } from '../js/schema.js';

// ---------------------------------------------------------------------------
// R2-T6-1: js/symbolic/executor.js — SYM.UNKNOWN propagation in cmp() & OP.SEL
// ---------------------------------------------------------------------------
test('R2-T6-1: cmp() propagates SYM.UNKNOWN so OP.CBR stops with unknown instead of forking', () => {
  const arg0 = { id: 'v0', kind: 'arg', name: 'x', bits: 64 };
  const zero = { id: 'v1', kind: 'const', const: 0n, bits: 64 };
  const unkVal = { id: 'v2', kind: 'tmp', bits: 64 };
  const unkInst = {
    id: 'i0',
    op: OP.BIN,
    sub: 'udiv',
    args: [{ value: arg0, bits: 64 }, { value: zero, bits: 64 }],
    dst: unkVal,
  };
  unkVal.def = unkInst;

  // CBZ on an unknown value must stop at line 834 with the underlying unknown reason
  const cbrCbz = {
    id: 'i1',
    op: OP.CBR,
    extra: { kind: 'cbz' },
    args: [{ value: unkVal, bits: 64 }],
  };
  const ret1 = { id: 'i2', op: OP.RET, args: [{ value: zero, bits: 64 }] };
  const ret2 = { id: 'i3', op: OP.RET, args: [{ value: zero, bits: 64 }] };
  const ir = {
    blocks: [
      { id: 0, index: 0, insts: [unkInst, cbrCbz], succ: [1, 2] },
      { id: 1, index: 1, insts: [ret1], succ: [] },
      { id: 2, index: 2, insts: [ret2], succ: [] },
    ],
  };

  const res = symbolicExecute(ir);
  assert.equal(res.paths.length, 1);
  assert.equal(res.paths[0].status, 'unknown');
  assert.equal(res.paths[0].reason, 'unsupported-value-op');
});

test('R2-T6-1: OP.SEL propagates SYM.UNKNOWN from then/else arms instead of returning SYM.ITE with status:complete', () => {
  const arg0 = { id: 'v0', kind: 'arg', reg: 'x0', name: 'x0', bits: 64 };
  const zero = { id: 'v1', kind: 'const', const: 0n, bits: 64 };
  const cmpVal = { id: 'v2', kind: 'tmp', bits: 1 };
  const cmpInst = {
    id: 'i0',
    op: OP.CMP,
    sub: 'sub',
    args: [{ value: arg0, bits: 64 }, { value: zero, bits: 64 }],
    dst: cmpVal,
  };
  cmpVal.def = cmpInst;

  const unkVal = { id: 'v3', kind: 'tmp', bits: 64 };
  const unkInst = {
    id: 'i1',
    op: OP.BIN,
    sub: 'udiv',
    args: [{ value: arg0, bits: 64 }, { value: zero, bits: 64 }],
    dst: unkVal,
  };
  unkVal.def = unkInst;

  // Test unknown in then arm
  const selThen = { id: 'v4', kind: 'tmp', bits: 64 };
  const selThenInst = {
    id: 'i2',
    op: OP.SEL,
    cond: 'eq',
    args: [{ value: unkVal, bits: 64 }, { value: zero, bits: 64 }, { value: cmpVal, bits: 1 }],
    dst: selThen,
  };
  selThen.def = selThenInst;
  const irThen = {
    blocks: [{ id: 0, index: 0, insts: [cmpInst, unkInst, selThenInst, { id: 'i3', op: OP.RET, args: [{ value: selThen, bits: 64 }] }], succ: [] }],
  };
  const resThen = symbolicExecute(irThen, { captureValues: true, inputs: { x0: { kind: SYM.SYM, name: 'x0', bits: 64 } } });
  assert.equal(resThen.paths[0].status, 'unknown');
  assert.equal(resThen.paths[0].returnValue?.kind, SYM.UNKNOWN);

  // Test unknown in else arm
  const selElse = { id: 'v5', kind: 'tmp', bits: 64 };
  const selElseInst = {
    id: 'i4',
    op: OP.SEL,
    cond: 'eq',
    args: [{ value: zero, bits: 64 }, { value: unkVal, bits: 64 }, { value: cmpVal, bits: 1 }],
    dst: selElse,
  };
  selElse.def = selElseInst;
  const irElse = {
    blocks: [{ id: 0, index: 0, insts: [cmpInst, unkInst, selElseInst, { id: 'i5', op: OP.RET, args: [{ value: selElse, bits: 64 }] }], succ: [] }],
  };
  const resElse = symbolicExecute(irElse, { captureValues: true, inputs: { x0: { kind: SYM.SYM, name: 'x0', bits: 64 } } });
  assert.equal(resElse.paths[0].status, 'unknown');
  assert.equal(resElse.paths[0].returnValue?.kind, SYM.UNKNOWN);
});

// ---------------------------------------------------------------------------
// R2-T6-2: bitblast-backend.js & exhaustive-backend.js pass maxExprDepth
// ---------------------------------------------------------------------------
test('R2-T6-2: BitBlastBvBackend and ExhaustiveBvBackend honor caller maxExprDepth in validateVerificationQuery', async () => {
  const x = createFreshSymbol(bvSort(4), 'x');
  let deep = x;
  // 1030 nested NOTs (even count -> equivalent to x) => depth 1032 > default 1024
  for (let i = 0; i < 1030; i += 1) deep = createUnary('not', deep);
  const deepUnsatQuery = createVerificationQuery({
    kind: VERIFICATION_QUERY_KIND.CONDITIONAL_EDGE_FEASIBILITY,
    claimKind: CLAIM_KIND.EDGE_INFEASIBLE,
    targetEntity: { fromBlock: 0, toBlock: 1 },
    constraints: [createCompare('ne', deep, x)],
  });

  // With maxExprDepth: 2048, depth 1032 passes validateVerificationQuery (not rejected at 1024)
  const bb = new BitBlastBvBackend({ maxExprDepth: 2048 });
  const bbSession = bb.createSession({ maxExprDepth: 2048 });
  try {
    const bbRes = await bbSession.check(deepUnsatQuery, { maxExprDepth: 2048 });
    assert.equal(bbRes.status, SOLVER_STATUS.UNSAT);
  } finally {
    await bbSession.dispose();
  }

  const ex = new ExhaustiveBvBackend({ maxExprDepth: 2048 });
  const exSession = ex.createSession({ maxExprDepth: 2048 });
  try {
    const exRes = await exSession.check(deepUnsatQuery, { maxExprDepth: 2048 });
    assert.notEqual(exRes.reason, 'expression-depth-budget-exceeded');
  } finally {
    await exSession.dispose();
  }

  // Tighter maxExprDepth (16) on a depth-32 query must fail with RESOURCE_LIMIT during validation
  let mid = x;
  for (let i = 0; i < 30; i += 1) mid = createUnary('not', mid);
  const midQuery = createVerificationQuery({
    kind: VERIFICATION_QUERY_KIND.CONDITIONAL_EDGE_FEASIBILITY,
    claimKind: CLAIM_KIND.EDGE_INFEASIBLE,
    targetEntity: { fromBlock: 0, toBlock: 1 },
    constraints: [createCompare('eq', mid, createBv(4, 5n))],
  });

  for (const Backend of [BitBlastBvBackend, ExhaustiveBvBackend]) {
    const tightBackend = new Backend({ maxExprDepth: 16 });
    const tightSession = tightBackend.createSession({ maxExprDepth: 16 });
    try {
      const tightRes = await tightSession.check(midQuery, { maxExprDepth: 16 });
      assert.equal(tightRes.status, SOLVER_STATUS.RESOURCE_LIMIT);
      assert.equal(tightRes.reason, 'expression-depth-budget-exceeded');
    } finally {
      await tightSession.dispose();
    }

    const okBackend = new Backend({ maxExprDepth: 64 });
    const okSession = okBackend.createSession({ maxExprDepth: 64 });
    try {
      const okRes = await okSession.check(midQuery, { maxExprDepth: 64 });
      assert.equal(okRes.status, SOLVER_STATUS.SAT);
      assert.equal((okRes.model instanceof Map ? okRes.model.get(x.symbolId) : okRes.model[x.symbolId]), 5n);
    } finally {
      await okSession.dispose();
    }
  }
});

// ---------------------------------------------------------------------------
// R2-T6-3: js/schema.js — indexedAccess rejects unallocated opc/option encodings
// ---------------------------------------------------------------------------
test('R2-T6-3: schema.js indexedAccess rejects unallocated opc=3/size>=2 and option bit14=0 while accepting valid register-offset STR/LDR', () => {
  const mkRegOffset = (sizeBits, opc, option, S = 1, rn = 0, rm = 1, rt = 2) =>
    (((sizeBits << 30) | (0b111000 << 24) | (opc << 22) | (1 << 21) | (rm << 16) | (option << 13) | (S << 12) | (0b10 << 10) | (rn << 5) | rt) >>> 0);

  // Control: valid STR X4, [X0, X1, LSL #3] (size=3, opc=0, option=011, S=1)
  const validStrReg = mkRegOffset(3, 0, 0b011, 1, 0, 1, 4);
  const resValidStr = decodeSchema(new Uint32Array([validStrReg]), 0x1000n);
  assert.ok(resValidStr != null && resValidStr.tables.length === 1, 'valid register-offset STR must produce an indexed table');
  assert.equal(resValidStr.best.kind, 'indexed');
  assert.equal(resValidStr.best.columnStride, 8);

  // Unallocated option (bit 14 = 0, option=001) on STR must be rejected
  const unallocOptionStr = mkRegOffset(3, 0, 0b001, 1, 0, 1, 4);
  assert.equal(decodeSchema(new Uint32Array([unallocOptionStr]), 0x1000n), null, 'option bit 14 == 0 must be rejected');

  // Control + unallocated opc=3 with sizeBits >= 2 tested via scaled load+mul+store pattern:
  // MOVZ X3, #100 ; <load-or-unalloc X2, [X0, X1, LSL #3]> ; MUL X4, X2, X3 ; STR X4, [X0, X1, LSL #3]
  const movzX3 = ((1 << 31) | (0b10 << 29) | (0b100101 << 23) | (0 << 21) | (100 << 5) | 3) >>> 0;
  const mulX4 = ((1 << 31) | (0b0011011000 << 21) | (3 << 16) | (31 << 10) | (2 << 5) | 4) >>> 0;
  const validLdrReg = mkRegOffset(3, 1, 0b011, 1, 0, 1, 2);
  const unallocOpc3Size3 = mkRegOffset(3, 3, 0b011, 1, 0, 1, 2);
  const unallocOpc3Size2 = mkRegOffset(2, 3, 0b011, 1, 0, 1, 2);

  const resControlScaled = decodeSchema(new Uint32Array([movzX3, validLdrReg, mulX4, validStrReg]), 0x1000n);
  assert.equal(resControlScaled.best.scaled.length, 1, 'valid LDR followed by MUL must record a scaled entry');
  assert.equal(resControlScaled.best.scaled[0].factor, 100);

  const resUnallocSize3 = decodeSchema(new Uint32Array([movzX3, unallocOpc3Size3, mulX4, validStrReg]), 0x1000n);
  assert.equal(resUnallocSize3.best.scaled.length, 0, 'unallocated opc=3 size=3 must not record a scaled entry');

  const resUnallocSize2 = decodeSchema(new Uint32Array([movzX3, unallocOpc3Size2, mulX4, validStrReg]), 0x1000n);
  assert.equal(resUnallocSize2.best.scaled.length, 0, 'unallocated opc=3 size=2 must not record a scaled entry');
});
