import assert from 'node:assert/strict';

import { createCapstoneX86Session } from '../phase5/helpers/capstone-session.mjs';
import { createX86DecodedInstruction } from '../../js/targets/architecture/x86_64/decoded-instruction.js';
import { dispatchX86MachineEffects } from '../../js/targets/architecture/x86_64/effects/index.js';
import { closeTrustedX86Partial } from '../../js/targets/architecture/x86_64/effects/trusted-decoder-terminal.js';
import { X86_LONG64_DECODER_WITNESSES } from '../../tools/validation/machine-effects/fixtures/x86-long64-decoder-witnesses.mjs';
import { bytesFromX86Long64WitnessHex } from '../../tools/validation/machine-effects/x86-long64-decoder-denominator.mjs';
import {
  evaluateX86Long64ClosureMatrix,
  validateX86Long64ClosureMatrix,
} from '../../tools/validation/machine-effects/x86-long64-closure-matrix.mjs';

const session = await createCapstoneX86Session();
try {
  // 1. Evaluate all 1,487 canonical x86-64 long-64 witnesses through the default dispatcher.
  assert.equal(X86_LONG64_DECODER_WITNESSES.length, 1487);
  const decodedRows = [];
  const witnessByName = new Map();

  for (const [id, name, hex] of X86_LONG64_DECODER_WITNESSES) {
    const bytes = bytesFromX86Long64WitnessHex(hex);
    const decoded = session.decode(bytes, 0x100000n + BigInt(id) * 0x20n);
    assert.equal(decoded.length, 1, `witness must decode to 1 instruction: ${name} (${hex})`);
    const instruction = createX86DecodedInstruction({ ...decoded[0], instructionId: `semantic-invariants:${id}` });
    const row = Object.freeze({ id, name, hex, instruction });
    decodedRows.push(row);
    witnessByName.set(name, row);
  }

  const matrix = evaluateX86Long64ClosureMatrix(decodedRows, dispatchX86MachineEffects);
  assert.equal(validateX86Long64ClosureMatrix(matrix), true);
  assert.equal(matrix.totalWitnessCount, 1487);
  assert.equal(matrix.unownedCount, 0, 'all 1487 witnesses must have canonical owners');
  assert.equal(matrix.semanticDefectCount, 0, `expected 0 semantic defects, got: ${JSON.stringify(matrix.semanticDefects.slice(0, 10))}`);
  assert.equal(matrix.semanticallySound, true);
  assert.ok(matrix.exactTotal >= 300, `expected exactTotal >= 300, got ${matrix.exactTotal}`);
  assert.equal(matrix.exactCount + matrix.exactWithIntrinsicCount + matrix.partialCount, 1487);
  for (const row of matrix.rows) {
    assert.ok(Array.isArray(row.semanticDefects));
    assert.equal(row.semanticDefects.length, 0, `unexpected semantic defect on ${row.name}`);
  }

  // 2. Direct tests of closeTrustedX86Partial:
  // (a) Memory address base + index dependency capture and exactArchitecturalSummary !== true.
  // addsubpd xmm0, xmmword ptr [rbx + rcx*4 + 0x10] => 66 0f d0 44 8b 10
  const sibDecoded = session.decode(Uint8Array.of(0x66, 0x0f, 0xd0, 0x44, 0x8b, 0x10), 0x200000n);
  assert.equal(sibDecoded.length, 1);
  const sibInstruction = createX86DecodedInstruction({ ...sibDecoded[0], instructionId: 'semantic-invariants:sib-addsubpd' });
  const sibDispatched = dispatchX86MachineEffects(sibInstruction);
  assert.equal(sibDispatched.result?.completeness, 'partial');
  const sibClosed = closeTrustedX86Partial(sibInstruction, sibDispatched.ownerId, sibDispatched.result);
  assert.equal(sibClosed.completeness, 'exact-with-intrinsic');
  assert.equal(sibClosed.operations.length, 1);
  assert.equal(sibClosed.operations[0].metadata?.exactArchitecturalSummary, false, 'closeTrustedX86Partial must never set exactArchitecturalSummary: true');
  const sibSummary = sibClosed.operations[0].effectSummary;
  assert.ok(sibSummary.registersRead.includes('rbx'), 'memory base register rbx must be in registersRead');
  assert.ok(sibSummary.registersRead.includes('rcx'), 'memory index register rcx must be in registersRead');
  assert.equal(sibSummary.memoryRead?.scope, 'accesses');
  assert.equal(sibSummary.memoryRead.accesses[0]?.addressExpr?.base, 'rbx');
  assert.equal(sibSummary.memoryRead.accesses[0]?.addressExpr?.index, 'rcx');

  // Verify the SIB closed bundle passes the closure matrix semantic invariants cleanly.
  const sibCheck = evaluateX86Long64ClosureMatrix(
    [{ id: 13, name: 'addsubpd', hex: '660fd0448b10', instruction: sibInstruction }],
    () => ({ ownerId: sibDispatched.ownerId, result: sibClosed }),
  );
  assert.equal(sibCheck.semanticDefectCount, 0);

  // (b) Instructions with unproven implicit side effects must NEVER be promoted to exact-with-intrinsic.
  const forbiddenPromotions = ['leave', 'maskmovdqu', 'vgatherdps', 'vpgatherdd', 'iret', 'saveprevssp'];
  for (const name of forbiddenPromotions) {
    const row = witnessByName.get(name);
    assert.ok(row, `expected witness '${name}' to exist`);
    const dispatched = dispatchX86MachineEffects(row.instruction);
    const causeHasDedicatedLifter = name === 'iret' || name === 'saveprevssp';
    if (causeHasDedicatedLifter) {
      // The dedicated system lifter was added by #9944. Its exact summary is
      // not a generic decoder promotion; require its state/control contract.
      assert.equal(dispatched.ownerId, 'system');
      assert.equal(dispatched.result.completeness, 'exact-with-intrinsic');
      const effect = dispatched.result.operations.find(op => op.kind === 'intrinsic');
      assert.equal(effect?.intrinsicId, `x86.system.${name}`);
      assert.equal(effect.metadata?.terminalizedBy, undefined);
      assert.equal(dispatched.result.controlEffect.kind, name === 'iret' ? 'return' : 'fallthrough');
      assert.notEqual(effect.effectSummary.memoryRead?.scope, 'none');
      assert.notEqual(effect.effectSummary.memoryWrite?.scope, 'none');
      assert.ok(effect.effectSummary.registersRead.length > 0);
      assert.ok(effect.effectSummary.registersWritten.length > 0);
      assert.equal(closeTrustedX86Partial(row.instruction, dispatched.ownerId, dispatched.result),
        dispatched.result, 'generic terminalization must leave a dedicated result unchanged');
    }
    const input = causeHasDedicatedLifter
      ? { completeness: 'partial', operations: [], controlEffect: { kind: 'unknown' } }
      : dispatched.result;
    const closed = closeTrustedX86Partial(row.instruction, dispatched.ownerId, input);
    assert.equal(
      closed.completeness,
      'partial',
      `${name} must remain partial and not be promoted to exact-with-intrinsic`,
    );
    for (const op of closed.operations || []) {
      assert.notEqual(op?.metadata?.exactArchitecturalSummary, true, `${name} must not carry exactArchitecturalSummary: true`);
    }
  }

  // (c) Across all 1,487 witnesses, closeTrustedX86Partial must never mint exactArchitecturalSummary: true
  // and every promoted bundle must satisfy all 4 semantic invariants (zero defects).
  const trustedPromotedMatrix = evaluateX86Long64ClosureMatrix(decodedRows, (instruction) => {
    const dispatched = dispatchX86MachineEffects(instruction);
    if (dispatched.result?.completeness !== 'partial') return dispatched;
    const closed = closeTrustedX86Partial(instruction, dispatched.ownerId, dispatched.result);
    if (closed.completeness === 'exact-with-intrinsic') {
      for (const op of closed.operations || []) {
        assert.notEqual(
          op?.metadata?.exactArchitecturalSummary,
          true,
          `closeTrustedX86Partial must never set exactArchitecturalSummary: true (${instruction.instructionFamily})`,
        );
      }
    }
    return { ownerId: dispatched.ownerId, result: closed };
  });
  assert.equal(trustedPromotedMatrix.semanticDefectCount, 0,
    `closeTrustedX86Partial produced semantic defects: ${JSON.stringify(trustedPromotedMatrix.semanticDefects.slice(0, 10))}`);

  // 3. Negative self-tests proving the 4 semantic invariants catch real defects.
  // (i) Missing memory address base/index dependency (non-NOP).
  const missingMemDep = evaluateX86Long64ClosureMatrix(
    [{ id: 13, name: 'addsubpd', hex: '660fd0448b10', instruction: sibInstruction }],
    () => ({
      ownerId: 'fp',
      result: {
        completeness: 'exact',
        operations: [{ kind: 'register-write', register: { registerId: 'ymm0' } }],
        controlEffect: { kind: 'fallthrough' },
        possibleFaults: [],
      },
    }),
  );
  assert.ok(missingMemDep.semanticDefectCount >= 2, 'must detect missing base (rbx) and index (rcx) address reads');
  assert.ok(missingMemDep.semanticDefects.every((d) => d.invariant === 'memory-address-dependency'));

  // Multi-byte NOP with memory operand must be excluded from memory address dependency defect.
  const nopRow = witnessByName.get('nop');
  assert.ok(nopRow);
  const nopCheck = evaluateX86Long64ClosureMatrix([nopRow], dispatchX86MachineEffects);
  assert.equal(nopCheck.semanticDefectCount, 0, 'multi-byte nop must not trigger memory-address-dependency defect');

  // (ii) VEX/EVEX missing upper-lane zeroing (zmmhN).
  const vaddpdRow = witnessByName.get('vaddpd');
  assert.ok(vaddpdRow);
  const missingUpperLane = evaluateX86Long64ClosureMatrix([vaddpdRow], () => ({
    ownerId: 'fp',
    result: {
      completeness: 'exact',
      operations: [
        { kind: 'register-read', register: { registerId: 'rax' } },
        { kind: 'register-write', register: { registerId: 'ymm8' } },
      ],
      controlEffect: { kind: 'fallthrough' },
      possibleFaults: [],
    },
  }));
  assert.ok(
    missingUpperLane.semanticDefects.some((d) => d.invariant === 'vex-evex-upper-lane-zeroing'),
    'must detect missing zmmh8 write for VEX xmm/ymm write',
  );

  // (iii) Non-NOP instruction marked exact with zero observable side effects.
  const rdrandRow = witnessByName.get('rdrand');
  assert.ok(rdrandRow);
  const fakeNoOp = evaluateX86Long64ClosureMatrix([rdrandRow], () => ({
    ownerId: 'system',
    result: {
      completeness: 'exact',
      operations: [],
      controlEffect: { kind: 'fallthrough' },
      possibleFaults: [],
    },
  }));
  assert.ok(
    fakeNoOp.semanticDefects.some((d) => d.invariant === 'non-nop-zero-side-effects'),
    'must detect non-NOP exact instruction with zero side effects',
  );

  // (iv) Raw lowercase rflags.* in intrinsic registersWritten without flagsWritten or flag-write.
  const unnormalizedFlag = evaluateX86Long64ClosureMatrix([rdrandRow], () => ({
    ownerId: 'system',
    result: {
      completeness: 'exact-with-intrinsic',
      operations: [{
        kind: 'intrinsic',
        effectSummary: {
          registersRead: [],
          registersWritten: ['rax', 'rflags.cf'],
          memoryRead: { scope: 'none' },
          memoryWrite: { scope: 'none' },
        },
      }],
      controlEffect: { kind: 'fallthrough' },
      possibleFaults: [],
    },
  }));
  assert.ok(
    unnormalizedFlag.semanticDefects.some((d) => d.invariant === 'flag-physical-state-normalization'),
    'must detect unnormalized lowercase rflags.cf in intrinsic registersWritten',
  );

  console.log(JSON.stringify({
    suite: 'x86-long64-semantic-invariants',
    totalWitnessCount: matrix.totalWitnessCount,
    exactCount: matrix.exactCount,
    exactWithIntrinsicCount: matrix.exactWithIntrinsicCount,
    exactTotal: matrix.exactTotal,
    partialCount: matrix.partialCount,
    unownedCount: matrix.unownedCount,
    semanticDefectCount: matrix.semanticDefectCount,
    semanticallySound: matrix.semanticallySound,
    trustedPromotedExactTotal: trustedPromotedMatrix.exactTotal,
    trustedPromotedSemanticDefectCount: trustedPromotedMatrix.semanticDefectCount,
  }));
  console.log('x86 long-64 semantic invariants (1487 witnesses + closeTrustedX86Partial): PASS');
} finally {
  session.close();
}
