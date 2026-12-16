// PR9993-B4-311 / PR9993-B4-313 / PR9993-B5-312 / PR9993-B5-314
// Ledger rows 311-314 (js/decompiler/passes/stack-{phi,return}-recovery.js).
// The historical hunks now live in the shared helper
// js/decompiler/passes/stack-join-arm-proof.js used by both passes.
//
// 1. controllerForMerge must never select the merge block itself: its own
//    branch executes after the join, so it cannot select the incoming value.
//    Failing input: merge block 3 (preds [1,2]) ends in cbr -> {2,1} and is
//    dominated by block 0 (cbr -> {1,2}).  Pre-fix base returned block 3's
//    cbr; expected block 0's cbr.
// 2. instructionsBefore must keep row-less (synthetic) instructions: their
//    order relative to the query row is unknown, so dropping them makes an
//    older store look like the reaching definition.
// 3. stack-return recovery fails closed on such a row-less intervening store.
//    Failing input: block 0 stores 42 -> stack:-8 (row 2) and branches to
//    block 1, which holds a row-less store 7 -> stack:-8, then load stack:-8
//    (row 4) and return.  Pre-fix base skipped the row-less store, walked to
//    block 0 and rewrote `return 42;`; expected: the return stays unrewritten.
// Replay: docs/audit/repro-pr-9993-J3-311-314.mjs (base-vs-head matrix).
import test from 'node:test';
import assert from 'node:assert/strict';

import {
  controllerForMerge, instructionsBefore, targetBlock, uniqueReachableMergePredecessorIndex,
} from '../../js/decompiler/passes/stack-join-arm-proof.js';
import { recoverExactStackReturn } from '../../js/decompiler/passes/stack-return-recovery.js';
import { expr } from '../../js/decompiler/ast/nodes.js';

function selfLoopMerge({ withIdom = true } = {}) {
  const t0 = { id: 't0', block: 0, row: 1, op: 'cbr', extra: { target: 0x10n }, args: [] };
  const t3 = { id: 't3', block: 3, row: 31, op: 'cbr', extra: { target: 0x20n }, args: [] };
  const idom = (value) => (withIdom ? value : undefined);
  const blocks = [
    { index: 0, startRow: 0, endRow: 1, pred: [], succ: [1, 2], insts: [t0], idom: idom(-1) },
    { index: 1, startRow: 10, endRow: 10, pred: [0, 3], succ: [3], insts: [], idom: idom(0) },
    { index: 2, startRow: 20, endRow: 20, pred: [0, 3], succ: [3], insts: [], idom: idom(0) },
    { index: 3, startRow: 30, endRow: 31, pred: [1, 2], succ: [2, 1], insts: [t3], idom: idom(0) },
  ];
  const rows = new Map([[0x10n, 10], [0x20n, 20]]);
  return {
    ir: {
      blocks,
      instructions: [t0, t3],
      idom: withIdom ? [-1, 0, 0, 0] : undefined,
      dominators: [new Set([0]), new Set([0, 1]), new Set([0, 2]), new Set([0, 3])],
    },
    opts: { rowOfAddress: (address) => rows.get(address) },
  };
}

// The same hook shapes the production passes pass into the shared helper.
const hooks = {
  terminal(block) {
    const insts = block?.insts || [];
    for (let i = insts.length - 1; i >= 0; i--) if (['cbr', 'br', 'ret'].includes(insts[i]?.op)) return insts[i];
    return null;
  },
  branchArms(ir, block, term, opts, passIndex) {
    const successors = block?.succ || [];
    const yes = targetBlock(ir, term, opts, passIndex);
    if (yes == null || !successors.includes(yes)) return { yes: null, no: null, exact: false };
    return { yes, no: successors.find((x) => x !== yes) ?? null, exact: true };
  },
  armIndex(ir, controller, successor, merge, predecessors) {
    return uniqueReachableMergePredecessorIndex(ir, controller.index, successor, merge, predecessors);
  },
};

test('controllerForMerge skips the merge block on the idom walk and the dominator scan', () => {
  for (const withIdom of [true, false]) {
    const { ir, opts } = selfLoopMerge({ withIdom });
    const control = controllerForMerge(ir, 3, [1, 2], opts, null, hooks);
    assert.equal(control?.term?.id, 't0', `withIdom=${withIdom}`);
    assert.notEqual(control?.term?.id, 't3');
  }
  // Negative control: the merge block is never accepted as its own arm source.
  const { ir } = selfLoopMerge();
  assert.equal(uniqueReachableMergePredecessorIndex(ir, 3, 2, 3, [1, 2]), -1);
});

test('instructionsBefore keeps row-less instructions in both index and scan paths', () => {
  const older = { id: 'old', block: 0, row: 1, op: 'store' };
  const rowless = { id: 'synth', block: 0, op: 'store' };
  const later = { id: 'later', block: 0, row: 9, op: 'store' };
  const ir = { blocks: [{ index: 0 }], instructions: [older, rowless, later] };
  assert.deepEqual(instructionsBefore(ir, 0, 5, null).map((i) => i.id).sort(), ['old', 'synth']);
  const passIndex = { blockInstsDesc: new Map([[0, [later, rowless, older]]]) };
  assert.deepEqual(instructionsBefore(ir, 0, 5, passIndex).map((i) => i.id), ['synth', 'old']);
  assert.equal(instructionsBefore(ir, 0, null, null).length, 3);
});

function rowlessStoreResult({ rowless }) {
  // Block 0 stores 42 to stack:-8 and falls through to block 1.  Block 1 holds
  // an optional row-less store of 7 to the same slot, then loads and returns.
  const v42 = { id: 'v42', reg: 'x1', bits: 64, const: 42n };
  const v7 = { id: 'v7', reg: 'x2', bits: 64, const: 7n };
  const vLoad = { id: 'vLoad', reg: 'x0', bits: 64 };
  const loc = { kind: 'stack', key: 'stack:-8', size: 8 };
  const iStore = { id: 'i2', block: 0, row: 2, address: 0x108n, op: 'store', size: 8, loc, args: [{ value: v42 }] };
  const iBr = { id: 'i2b', block: 0, row: 3, address: 0x10an, op: 'br', args: [] };
  const iSynth = { id: 'i2s', block: 1, op: 'store', size: 8, loc, args: [{ value: v7 }] };
  const iLoad = { id: 'i3', block: 1, row: 4, address: 0x10cn, op: 'load', size: 8, dst: vLoad, loc, args: [] };
  const iRet = { id: 'i4', block: 1, row: 5, address: 0x110n, op: 'ret', args: [{ value: vLoad }] };
  vLoad.def = iLoad;
  const block1 = rowless ? [iSynth, iLoad, iRet] : [iLoad, iRet];
  const loadExpr = expr.load({ kind: 'stack', key: 'stack:-8', name: 'var_8', text: 'var_8', size: 8 }, 64,
    { rows: [4], addresses: [0x10cn], ir: ['i3'] });
  return {
    semantic: true,
    ir: {
      entry: 0,
      blocks: [
        { index: 0, pred: [], succ: [1], insts: [iStore, iBr] },
        { index: 1, pred: [0], succ: [], insts: block1 },
      ],
      instructions: [iStore, iBr, ...block1],
      values: [v42, v7, vLoad],
      dominators: [new Set([0]), new Set([0, 1])],
    },
    semanticAst: {
      values: [
        { valueId: 'v42', expression: expr.constant(42n, 64) },
        { valueId: 'v7', expression: expr.constant(7n, 64) },
        { valueId: 'vLoad', expression: loadExpr },
      ],
      outputs: [{ name: 'return', expression: loadExpr }],
    },
    cAst: {
      signature: 'int64_t fn(void)',
      declarations: [],
      body: [{
        kind: 'stmt', indent: 1, text: 'return var_8;', row: 5,
        source: { rows: [5], addresses: [0x110n], ir: ['i4'] },
        semantic: { op: 'return', ir: 'i4', expression: loadExpr },
      }],
    },
  };
}

test('stack-return recovery fails closed on a row-less intervening stack store', () => {
  const positive = rowlessStoreResult({ rowless: false });
  recoverExactStackReturn(positive, {});
  assert.equal(positive.cAst.body[0].text, 'return 42;', 'positive control: ordinary reaching store is recovered');

  const negative = rowlessStoreResult({ rowless: true });
  recoverExactStackReturn(negative, {});
  assert.equal(negative.cAst.body[0].text, 'return var_8;', 'row-less store must not be skipped');
});
