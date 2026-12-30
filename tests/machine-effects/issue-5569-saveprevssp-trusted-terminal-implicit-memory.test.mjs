import assert from 'node:assert/strict';
import { createCapstoneX86Session } from '../phase5/helpers/capstone-session.mjs';
import { createX86DecodedInstruction } from '../../js/targets/architecture/x86_64/decoded-instruction.js';
import { dispatchX86MachineEffects } from '../../js/targets/architecture/x86_64/effects/index.js';
import { closeTrustedX86Partial } from '../../js/targets/architecture/x86_64/effects/trusted-decoder-terminal.js';

// Issue #5569: SAVEPREVSSP architecturally reads/writes shadow-stack tokens
// (never memoryRead/Write:none), while RDMSR/WRMSR are register-only MSR
// transfers. Meanwhile, closeTrustedX86Partial still refuses to promote any
// unproven operandless system partial.

function projectTerminal(instruction) {
  const outcome = dispatchX86MachineEffects(instruction, { closureMatrixTerminal: true });
  return { ownerId: outcome.ownerId, result: closeTrustedX86Partial(
    instruction, outcome.ownerId, outcome.result, { closureMatrixTerminal: true },
  ) };
}

const capstone = await createCapstoneX86Session();
try {
  for (const [raw, mnemonic] of [
    [[0xf3, 0x0f, 0x01, 0xea], 'saveprevssp'],
    [[0x0f, 0x32], 'rdmsr'],
    [[0x0f, 0x30], 'wrmsr'],
  ]) {
    const decoded = capstone.decode(raw, 0x1000n);
    assert.equal(decoded.length, 1, `instruction must decode once: ${mnemonic}`);
    const instruction = createX86DecodedInstruction({
      ...decoded[0],
      instructionId: `issue-5569:${mnemonic}`,
      detail: { ...(decoded[0].detail ?? {}), flagsKind: 'eflags' },
    });
    assert.equal(instruction.mnemonic, mnemonic);
    const memoryOperands = (instruction.detail?.operands || []).filter((operand) => operand?.type === 'memory');
    assert.equal(memoryOperands.length, 0, `${mnemonic} must be operandless for this proof`);

    const outcome = projectTerminal(instruction);
    assert.equal(outcome.ownerId, 'system', `${mnemonic} must stay with the system owner`);
    const result = outcome.result;
    assert.equal(result?.completeness, 'exact-with-intrinsic', `${mnemonic} uses dedicated system semantics`);
    assert.notEqual(result?.metadata?.terminalizedBy, 'trusted-capstone-structured-intrinsic');
    assert.equal(result?.controlEffect?.kind, 'fallthrough');
    const summary = result?.operations?.find((op) => op.kind === 'intrinsic')?.effectSummary;
    if (mnemonic === 'saveprevssp') {
      assert.equal(summary?.memoryRead?.scope, 'all', 'SAVEPREVSSP must declare conservative shadow-stack read');
      assert.equal(summary?.memoryWrite?.scope, 'all', 'SAVEPREVSSP must declare conservative shadow-stack write');
    } else {
      assert.equal(summary?.memoryRead?.scope, 'none', `${mnemonic} is register-only (no memory read)`);
      assert.equal(summary?.memoryWrite?.scope, 'none', `${mnemonic} is register-only (no memory write)`);
    }

    // Trusted terminal boundary still refuses to promote an unproven operandless system partial.
    const syntheticPartial = {
      instructionId: instruction.instructionId,
      architectureId: 'x86_64',
      mode: 'long-64',
      completeness: 'partial',
      controlEffect: { kind: 'unknown' },
      operations: [],
      possibleFaults: [],
      unknownEffects: { categories: ['memory'], reason: 'synthetic-unproven', preservation: 'not-assumed' },
      origin: { instructionIds: [instruction.instructionId] },
    };
    assert.strictEqual(closeTrustedX86Partial(instruction, 'system', syntheticPartial, { closureMatrixTerminal: true }), syntheticPartial);
  }

  const sgdt = capstone.decode([0x0f, 0x01, 0x00], 0x3000n);
  const sgdtInstruction = createX86DecodedInstruction({
    ...sgdt[0],
    instructionId: 'issue-5569:sgdt-explicit-memory',
    detail: { ...(sgdt[0].detail ?? {}), flagsKind: 'eflags' },
  });
  const sgdtOutcome = projectTerminal(sgdtInstruction);
  assert.equal(sgdtOutcome.ownerId, 'system');
  assert.equal(sgdtOutcome.result?.completeness, 'exact-with-intrinsic');
  const sgdtSummary = sgdtOutcome.result?.operations?.[0]?.effectSummary;
  assert.equal(sgdtSummary?.memoryWrite?.scope, 'accesses', 'SGDT keeps its explicit 10-byte pseudo-descriptor write');

  // Default path (without closureMatrixTerminal) uses dedicated SGDT semantics
  const sgdtDefault = dispatchX86MachineEffects(sgdtInstruction);
  assert.equal(sgdtDefault.ownerId, 'system');
  assert.equal(sgdtDefault.result?.completeness, 'exact-with-intrinsic');
  assert.equal(sgdtDefault.result?.metadata?.terminalizedBy ?? null, null);
  assert.equal(sgdtDefault.result?.operations?.[0]?.intrinsicId, 'x86.system.sgdt');
  assert.equal(sgdtDefault.result?.controlEffect?.kind, 'fallthrough');

  // Negative control: malformed/register-form SGDT stays fail-closed partial
  const badSgdt = createX86DecodedInstruction({
    ...sgdt[0],
    instructionId: 'issue-5569:sgdt-malformed-register',
    rawBytes: new Uint8Array([0x0f, 0x01, 0xc0]),
    length: 3,
    detail: { ...(sgdt[0].detail ?? {}), flagsKind: 'eflags' },
  });
  const badOutcome = dispatchX86MachineEffects(badSgdt, { closureMatrixTerminal: true });
  assert.equal(badOutcome.result?.completeness, 'partial');
  assert.equal(badOutcome.result?.metadata?.encodingValidated, false);
} finally {
  capstone.close();
}

console.log('issue-5569 operandless system implicit memory stays fail-closed partial: PASS');
