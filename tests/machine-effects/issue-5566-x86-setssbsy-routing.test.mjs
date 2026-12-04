import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

import { createX86DecodedInstruction } from '../../js/targets/architecture/x86_64/decoded-instruction.js';
import { dispatchX86MachineEffects } from '../../js/targets/architecture/x86_64/effects/index.js';
import { closeTrustedX86Partial } from '../../js/targets/architecture/x86_64/effects/trusted-decoder-terminal.js';
import { canonicalX86ConditionCode } from '../../js/targets/architecture/x86_64/effects/flags.js';
import { createCapstoneX86Session } from '../phase5/helpers/capstone-session.mjs';

const indexSource = readFileSync(new URL('../../js/targets/architecture/x86_64/effects/index.js', import.meta.url), 'utf8');

function makeX86(family, mnemonic = family, operands = []) {
  return createX86DecodedInstruction({
    address: 0x1000n,
    length: 3,
    rawBytes: new Uint8Array([0x0f, 0x01, 0xe8]),
    mode: 'long-64',
    instructionId: family,
    instructionCode: 1,
    instructionFamily: family,
    mnemonic,
    detailAvailable: true,
    detailStatus: 'complete',
    detail: { operandCount: operands.length, operands, implicitReads: [], implicitWrites: [] },
  });
}

// SETcc is a finite ISA family.  SETSSBSY and arbitrary set* spellings must
// never acquire integer/condition-code authority from the mnemonic prefix.
for (const condition of ['o','no','b','ae','e','ne','be','a','s','ns','p','np','l','ge','le','g']) {
  assert.ok(canonicalX86ConditionCode(condition), `SET${condition.toUpperCase()} condition must remain recognized`);
}
assert.equal(canonicalX86ConditionCode('ssbsy'), null);
assert.equal(canonicalX86ConditionCode('definitely-not-a-condition'), null);

// Behavioral dispatch: Genuine canonical SETcc instructions must retain integer owner
for (const cc of ['sete', 'setne', 'setb', 'setae']) {
  const inst = makeX86(cc, cc, [
    { type: 'register', register: 'al', access: 'write' },
  ]);
  const dispatched = dispatchX86MachineEffects(inst);
  assert.equal(dispatched.ownerId, 'integer', `${cc} must maintain integer owner`);
  assert.ok(dispatched.result, `${cc} must have a valid result`);
  assert.equal(dispatched.result.completeness, 'exact', `${cc} must have exact completeness`);
}

// Behavioral dispatch: Trusted structured SETSSBSY must route to system owner with dedicated shadow-stack semantics
const setssbsy = makeX86('setssbsy', 'setssbsy');
const dispatchedSetssbsy = dispatchX86MachineEffects(setssbsy);
assert.equal(dispatchedSetssbsy.ownerId, 'system', 'SETSSBSY must route to system owner');
assert.ok(dispatchedSetssbsy.result != null, 'SETSSBSY must produce a result from system owner');
assert.equal(dispatchedSetssbsy.result.completeness, 'exact-with-intrinsic', 'SETSSBSY uses dedicated shadow-stack semantics');
assert.equal(dispatchedSetssbsy.result.controlEffect?.kind, 'fallthrough', 'SETSSBSY control falls through');
assert.ok(Array.isArray(dispatchedSetssbsy.result.possibleFaults) && dispatchedSetssbsy.result.possibleFaults.length > 0, 'SETSSBSY declares architectural faults');

// Behavioral dispatch: Unknown non-SETcc set* instructions must fail closed to fallback without exact semantic authority
for (const fakeSet of ['setunknown', 'setxyz', 'setfoo']) {
  const inst = makeX86(fakeSet, fakeSet);
  const dispatched = dispatchX86MachineEffects(inst);
  assert.equal(dispatched.ownerId, 'fallback', `${fakeSet} must route to fallback`);
  assert.equal(dispatched.result, null, `${fakeSet} must not gain exact semantic authority`);
}

assert.match(indexSource, /instructionFamily\.startsWith\('set'\)\s*&&\s*!isCanonicalSetccFamily\(instructionFamily\)/);
assert.match(indexSource, /const systemSet = liftX86SystemEffects\(instruction, context\)/);
assert.match(indexSource, /ownerId:'system', result:terminalize\(instruction, 'system', systemSet, context, provenanceSource\)/);
assert.match(indexSource, /return dispatchWithDecoderSource\(decoded, context, decoded\)/);

// Exercise the actual decoder provenance used by terminalization as well.
const session = await createCapstoneX86Session();
try {
  const decoded = session.decode(Uint8Array.of(0xf3, 0x0f, 0x01, 0xe8), 0x1000n);
  assert.equal(decoded.length, 1);
  assert.equal(decoded[0].instructionFamily, 'setssbsy');
  const instruction = createX86DecodedInstruction({
    ...decoded[0], instructionId: 'issue-5566:decoded-setssbsy',
  });
  const actual = dispatchX86MachineEffects(instruction);
  assert.equal(actual.ownerId, 'system');
  assert.equal(actual.result.completeness, 'exact-with-intrinsic');
  const summary = actual.result.operations.find((op) => op.kind === 'intrinsic')?.effectSummary;
  assert.equal(summary?.memoryRead?.scope, 'all');
  assert.equal(summary?.memoryWrite?.scope, 'all');
  assert.equal(actual.result.controlEffect?.kind, 'fallthrough');
  assert.notEqual(actual.result.metadata?.terminalizedBy, 'trusted-capstone-structured-intrinsic');
  assert.ok(Array.isArray(actual.result.possibleFaults) && actual.result.possibleFaults.length > 0);
  // The terminal boundary still refuses to promote an unproved operandless system partial.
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
  for (const context of [{}, { closureMatrixTerminal: true }]) {
    assert.equal(closeTrustedX86Partial(instruction, actual.ownerId, syntheticPartial, context), syntheticPartial,
      'a public decoder row without implicit-memory proof must preserve the system partial');
  }
} finally {
  session.close();
}

console.log('issue-5566-x86-setssbsy-routing: PASS');
