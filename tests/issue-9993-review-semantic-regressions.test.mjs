import assert from 'node:assert/strict';
import test from 'node:test';

import { MiniArm64Emu } from '../js/targets/architecture/arm64/mini-arm64-emu.js';
import { dispatchX86MachineEffects } from '../js/targets/architecture/x86_64/effects/index.js';
import { createCapstoneX86Session } from './phase5/helpers/capstone-session.mjs';

// ARM ARM FPMulAdd: after FPProcessNaNs3, a quiet-NaN addend with an
// infinity * zero product yields the default NaN (FPCR.AH = 0), matching
// hardware and unicorn, not the addend's payload.
test('FMADD inf*0 + quiet NaN addend returns the default NaN', () => {
  // ldr d1/d2/d3 (literals), fmadd d0, d1, d2, d3, fmov x0, d0, ret
  const words = [0x5c000101, 0x5c000122, 0x5c000143, 0x1f420c20, 0x9e660000, 0xd65f03c0];
  const seg = new Uint8Array(0x38);
  const dv = new DataView(seg.buffer);
  words.forEach((w, i) => dv.setUint32(i * 4, w, true));
  dv.setBigUint64(0x20, 0x7ff0000000000000n, true); // +inf
  dv.setBigUint64(0x28, 0n, true); // +0
  dv.setBigUint64(0x30, 0x7ff8000000001234n, true); // quiet NaN with payload
  const emu = new MiniArm64Emu([{ va: 0x100000000n, bytes: seg }], [], { entryVa: 0x100000000n, maxSteps: 64 });
  emu.run();
  assert.equal(emu.gpr[0], 0x7ff8000000000000n);
});

// A 32-bit register destination is written even when the masked shift count
// is 0: the upper 32 bits are zeroed (observed on hardware for SHLD/SHRD,
// like SHL r32, 0). Flags stay unchanged.
test('SHLD/SHRD r32 with an effective count of 0 still zero-extends the destination', async () => {
  const session = await createCapstoneX86Session();
  try {
    for (const hex of ['0fa4c800', '0facc820']) {
      const bytes = Uint8Array.from(hex.match(/../g).map((h) => parseInt(h, 16)));
      const [row] = session.decode(bytes, 0x401000n);
      const { result } = dispatchX86MachineEffects({ ...row, instructionId: 'i0' });
      assert.equal(result.completeness, 'exact', hex);
      const writes = result.operations.filter((o) => o.kind === 'register-write');
      assert.equal(writes.length, 1, hex);
      assert.equal(writes[0].register.registerId, 'rax', hex);
      assert.equal(writes[0].metadata.writePolicy, 'zero-extend-32', hex);
      assert.equal(result.operations.filter((o) => o.kind === 'flag-write').length, 0, hex);
    }
    // A 16-bit destination keeps bits 63:16, so count 0 writes nothing.
    const bytes = Uint8Array.from([0x66, 0x0f, 0xa4, 0xc8, 0x00]);
    const [row] = session.decode(bytes, 0x401000n);
    const { result } = dispatchX86MachineEffects({ ...row, instructionId: 'i0' });
    assert.equal(result.operations.filter((o) => o.kind === 'register-write').length, 0);
  } finally {
    session.dispose?.();
  }
});
