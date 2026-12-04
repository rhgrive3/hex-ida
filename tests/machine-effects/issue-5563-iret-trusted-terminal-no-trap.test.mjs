import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { createCapstoneX86Session } from '../phase5/helpers/capstone-session.mjs';
import { createX86DecodedInstruction } from '../../js/targets/architecture/x86_64/decoded-instruction.js';
import { dispatchX86MachineEffects } from '../../js/targets/architecture/x86_64/effects/index.js';
import { closeTrustedX86Partial } from '../../js/targets/architecture/x86_64/effects/trusted-decoder-terminal.js';

// Issue #5563: IRET/IRETD/IRETQ must never be reclassified as a `trap`.
// Dedicated interrupt-return semantics in system.js now emit `return` control
// with implicit stack/CET memory summaries, while closeTrustedX86Partial still
// refuses to promote any unproved `iret` partial into a trap or terminal bundle.

function projectTerminal(instruction) {
  const outcome = dispatchX86MachineEffects(instruction, { closureMatrixTerminal: true });
  return { ownerId: outcome.ownerId, result: closeTrustedX86Partial(
    instruction, outcome.ownerId, outcome.result, { closureMatrixTerminal: true },
  ) };
}

const capstone = await createCapstoneX86Session();
try {
  for (const [raw, mnemonic] of [
    [[0x48, 0xcf], 'iretq'],
    [[0xcf], 'iretd'],
    [[0x66, 0xcf], 'iret'],
  ]) {
    const decoded = capstone.decode(raw, 0x1000n);
    assert.equal(decoded.length, 1, `instruction must decode once: ${mnemonic}`);
    const instruction = createX86DecodedInstruction({
      ...decoded[0],
      instructionId: `issue-5563:${mnemonic}`,
      detail: { ...(decoded[0].detail ?? {}), flagsKind: 'eflags' },
    });
    assert.equal(instruction.mnemonic, mnemonic);

    const outcome = projectTerminal(instruction);
    assert.equal(outcome.ownerId, 'system', `${mnemonic} must stay with the system owner`);
    const result = outcome.result;
    assert.equal(result?.completeness, 'exact-with-intrinsic', `${mnemonic} uses dedicated interrupt-return semantics`);
    assert.equal(result?.controlEffect?.kind, 'return', `${mnemonic} control must be return`);
    assert.notEqual(result?.controlEffect?.kind, 'trap', `${mnemonic} must never be reclassified as a trap`);
    assert.notEqual(result?.metadata?.terminalizedBy, 'trusted-capstone-structured-intrinsic');
    const summary = result?.operations?.find((op) => op.kind === 'intrinsic')?.effectSummary;
    assert.equal(summary?.memoryRead?.scope, 'all', `${mnemonic} reads interrupt frame from stack`);
    assert.ok(Array.isArray(result?.possibleFaults) && result.possibleFaults.length > 0, `${mnemonic} declares architectural faults`);

    // Trusted terminal boundary still refuses to promote a synthetic partial for IRET*.
    const syntheticPartial = {
      instructionId: instruction.instructionId,
      architectureId: 'x86_64',
      mode: 'long-64',
      completeness: 'partial',
      controlEffect: { kind: 'unknown' },
      operations: [],
      possibleFaults: [],
      unknownEffects: { categories: ['control'], reason: 'synthetic-unproven', preservation: 'not-assumed' },
      origin: { instructionIds: [instruction.instructionId] },
    };
    assert.strictEqual(closeTrustedX86Partial(instruction, 'system', syntheticPartial, { closureMatrixTerminal: true }), syntheticPartial);
    assert.strictEqual(closeTrustedX86Partial(instruction, 'control', syntheticPartial, { closureMatrixTerminal: true }), syntheticPartial,
      `${mnemonic}: a public control projection must also refuse IRET without the system implicit-memory guard`);
  }
} finally {
  capstone.close();
}

const terminalSource = await readFile(
  new URL('../../js/targets/architecture/x86_64/effects/trusted-decoder-terminal.js', import.meta.url),
  'utf8',
);
assert.doesNotMatch(
  terminalSource,
  /groups\.has\('int'\)\s*\|\|\s*groups\.has\('iret'\)/,
  'the iret decoder group must not feed the trap promotion branch',
);

console.log('issue-5563 trusted terminal must not convert IRET* into a trap: PASS');
