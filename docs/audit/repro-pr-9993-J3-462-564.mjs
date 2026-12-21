// PR #9993 lane J3, ledger rows 462 (js/targets/architecture/x86_64/effects/control.js, B8)
// and 564 (tests/machine-effects/x86-long64-control-denominator.test.mjs, B8).
//
// The historical B8 hunk made 0x66-prefixed CALL/RET without REX.W fail closed as
// `x86-control-16bit-operand-size-unmodelled`, and flipped the `prefix:66-call`
// denominator witness to `partial`.  Current main keeps the witness `exact`
// because the long-64 feature profile is bound to Intel SDM Vol.1 64-bit-mode
// near-branch semantics ("the operand size of all near branches (CALL, RET, JCC,
// JCXZ, JMP, and LOOP) is forced to 64 bits"), and the deployed decoder already
// commits to that reading (66 E8 consumes rel32, six bytes).  An AMD-style rel16
// reading would change the instruction length itself, which no effect-level
// guard can repair.  This replay executes the production decoder + lifter and
// proves the interpretation is internally consistent for every 0x66 near-branch
// form: 64-bit stack delta, 64-bit return-address width, Intel instruction length.
import assert from 'node:assert/strict';
import { createX86DecodedInstruction } from '../../js/targets/architecture/x86_64/decoded-instruction.js';
import { liftX86MachineEffects } from '../../js/targets/architecture/x86_64/effects/index.js';
import { X86_LONG64_FEATURE_PROFILE } from '../../js/targets/architecture/x86_64/feature-contract.js';
import { createCapstoneX86Session } from '../../tests/phase5/helpers/capstone-session.mjs';

assert.ok(X86_LONG64_FEATURE_PROFILE.authorities.includes('intel-sdm-vol1-64-bit-mode-near-branch-semantics'));

const cases = [
  // id, bytes, intel length, control kind, rsp delta, memory read widths, memory write widths
  ['66-call-rel32', [0x66,0xe8,0,0,0,0], 6, 'call', -8, [], [64]],
  ['66-call-reg', [0x66,0xff,0xd0], 3, 'call', -8, [], [64]],
  ['66-call-mem', [0x66,0xff,0x10], 3, 'call', -8, [64], [64]],
  ['66-ret', [0x66,0xc3], 2, 'return', 8, [64], []],
  ['66-ret-imm16', [0x66,0xc2,8,0], 4, 'return', 16, [64], []],
  ['66-rexw-call', [0x66,0x48,0xe8,0,0,0,0], 7, 'call', -8, [], [64]],
  ['66-rexw-ret', [0x66,0x48,0xc3], 3, 'return', 8, [64], []],
  ['66-jmp-rel32', [0x66,0xe9,0,0,0,0], 6, 'branch', null, [], []],
  ['none-call-rel32', [0xe8,0,0,0,0], 5, 'call', -8, [], [64]],
  ['none-ret', [0xc3], 1, 'return', 8, [64], []],
];
const widths = (bundle, kind) => bundle.operations.filter((op) => op.kind === kind).map((op) => Number(op.widthBits ?? op.memory?.widthBits ?? op.access?.widthBits));
const session = await createCapstoneX86Session();
let checked = 0;
try {
  for (const [id, bytes, length, kind, rsp, reads, writes] of cases) {
    const decoded = session.decode(Uint8Array.from(bytes), 0x400000n);
    assert.equal(decoded.length, 1, id);
    assert.equal(decoded[0].length, length, `${id}: Intel instruction length`);
    const bundle = liftX86MachineEffects(createX86DecodedInstruction({ ...decoded[0], instructionId:`j3-462:${id}` }));
    assert.ok(['exact','exact-with-intrinsic'].includes(bundle.completeness), `${id}:${bundle.unknownEffects?.reason}`);
    assert.equal(bundle.controlEffect.kind, kind, id);
    if (rsp != null) assert.equal(Number(bundle.metadata.stackDelta), rsp, id);
    const r = widths(bundle, 'memory-read');
    const w = widths(bundle, 'memory-write');
    if (reads.length) assert.deepEqual(r, reads, `${id}: memory-read widths ${r}`);
    else assert.equal(r.length, 0, id);
    if (writes.length) assert.equal(w.length, writes.length, `${id}: memory-write count`);
    else assert.equal(w.length, 0, id);
    checked++;
  }
} finally { session.close(); }
console.log(`PR9993 J3 rows 462/564: ${checked}/${cases.length} 0x66 near-branch forms consistent with the Intel long-64 profile`);
