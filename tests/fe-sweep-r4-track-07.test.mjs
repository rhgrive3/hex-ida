import test from 'node:test';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { fileURLToPath } from 'node:url';
import assert from 'node:assert/strict';

import { V6Workbench } from '../js/ui/v6-workbench-bridge.js';
import { ABI_LOC_KIND, ABI_FLAGS, exportCustomAbiWasm192, validateCustomAbiSpec } from '../js/analysis/recovery/custom-abi-spec.js';
import { STACK_SLOT_FLAGS } from '../js/analysis/recovery/stack-slot-override.js';

test('R4-T7-01: manualRecoveryController.addOrUpdateFuncChunk persists into V6Workbench.funcChunks and exports ownerVa', () => {
  const wb = new V6Workbench(null);

  const res = wb.manualRecoveryController.addOrUpdateFuncChunk({
    funcVa: '0x100001000',
    startVa: '0x100002000',
    endVa: '0x100002040',
  });
  assert.equal(res.ok, true);

  // Stored in FuncChunkTable under owner 0x100001000n
  const ownerChunks = wb.funcChunks.byOwner.get(0x100001000n);
  assert.ok(Array.isArray(ownerChunks) && ownerChunks.length === 1);
  assert.equal(ownerChunks[0].startVa, 0x100002000n);
  assert.equal(ownerChunks[0].endVa, 0x100002040n);

  // Exported delta preserves ownerVa
  const exported = wb.exportV2DeltaFields();
  assert.equal(exported.funcChunks.length, 1);
  assert.equal(exported.funcChunks[0].ownerVa, '0x100001000');
  assert.equal(exported.funcChunks[0].startVa, '0x100002000');
  assert.equal(exported.funcChunks[0].endVa, '0x100002040');

  // Round-trip via importV2DeltaFields using FuncChunkTable's ownerFuncVa format too
  wb.importV2DeltaFields({
    funcChunks: [
      { ownerFuncVa: 0x100003000n, startVa: 0x100004000n, endVa: 0x100004080n },
    ],
  });
  assert.equal(wb.funcChunks.byOwner.get(0x100003000n)?.length, 1);
  assert.equal(wb.exportV2DeltaFields().funcChunks[0].ownerVa, '0x100003000');
});

test('R4-T7-02: manualRecoveryController.setCustomAbi with arguments persists into V6Workbench.customAbis', () => {
  const wb = new V6Workbench(null);

  const res = wb.manualRecoveryController.setCustomAbi({
    funcVa: '0x100005000',
    signature: 'int64_t __userpurge helper@<x0>(void *ctx@<x20>, uint64_t key@<0x10[sp]>) __purge(16)',
  });
  assert.equal(res.ok, true);

  const stored = wb.customAbis.get(0x100005000n);
  assert.ok(stored, 'custom ABI should be stored in CustomAbiStore');
  assert.equal(stored.argCount, 2);
  assert.equal(stored.abiFlags & ABI_FLAGS.USERPURGE, ABI_FLAGS.USERPURGE);
  assert.equal(stored.retLoc.locKind, ABI_LOC_KIND.GPR);
  assert.equal(stored.retLoc.regId, 0);
  assert.equal(stored.argLocs[0].locKind, ABI_LOC_KIND.GPR);
  assert.equal(stored.argLocs[0].regId, 20);
  assert.equal(stored.argLocs[1].locKind, ABI_LOC_KIND.STACK);
  assert.equal(stored.argLocs[1].spOffset, 0x10);

  // Also works for register-pair and x86_64 locations without signature string
  const res2 = wb.manualRecoveryController.setCustomAbi({
    funcVa: '0x100006000',
    cc: '__usercall',
    retType: '__int128',
    retLoc: 'x0:x1',
    args: [{ decl: 'uint64_t a', loc: 'rax' }, { decl: 'double b', loc: 'xmm0' }],
  });
  assert.equal(res2.ok, true);
  const stored2 = wb.customAbis.get(0x100006000n);
  assert.ok(stored2);
  assert.equal(stored2.retLoc.locKind, ABI_LOC_KIND.GPR_PAIR);
  assert.equal(stored2.retLoc.regId, 0);
  assert.equal(stored2.retLoc.regIdHi, 1);
  assert.equal(stored2.argLocs[0].locKind, ABI_LOC_KIND.GPR);
  assert.equal(stored2.argLocs[0].regId, 0);
  assert.equal(stored2.argLocs[1].locKind, ABI_LOC_KIND.FPR_SIMD);
  assert.equal(stored2.argLocs[1].regId, 0);
});

test('R4-T7-03: manualRecoveryController.setStackSlotOverride preserves typeName and slotFlags (including fpRel separation)', () => {
  const wb = new V6Workbench(null);

  const spRes = wb.manualRecoveryController.setStackSlotOverride({
    funcVa: '0x100007000',
    spOffset: -16,
    byteSize: 8,
    type: 'uint64_t',
    forceSplit: true,
    noRegPromote: true,
    fpRel: false,
  });
  assert.equal(spRes.ok, true);

  // Same offset (-16) but fpRel: true should NOT collide with SP-relative slot
  wb.importV2DeltaFields({
    stackSlotOverrides: [
      {
        funcVa: '0x100007000',
        spOffset: -16,
        byteSize: 8,
        type: 'uint64_t',
        forceSplit: true,
        noRegPromote: true,
        fpRel: false,
      },
      {
        funcVa: '0x100007000',
        spOffset: -16,
        byteSize: 8,
        type: 'struct Context *',
        forceMerge: true,
        fpRel: true,
      },
    ],
  });

  const list = wb.stackOverrides.byFunc.get(0x100007000n);
  assert.ok(Array.isArray(list) && list.length === 2, 'SP-relative and FP-relative slots at same offset must coexist');

  const spSlot = list.find((s) => (s.slotFlags & STACK_SLOT_FLAGS.FP_REL) === 0);
  const fpSlot = list.find((s) => (s.slotFlags & STACK_SLOT_FLAGS.FP_REL) !== 0);

  assert.ok(spSlot);
  assert.equal(spSlot.typeName, 'uint64_t');
  assert.equal(spSlot.slotFlags, STACK_SLOT_FLAGS.FORCE_SPLIT | STACK_SLOT_FLAGS.NO_REG_PROMOTE);

  assert.ok(fpSlot);
  assert.equal(fpSlot.typeName, 'struct Context *');
  assert.equal(fpSlot.slotFlags, STACK_SLOT_FLAGS.FORCE_MERGE | STACK_SLOT_FLAGS.FP_REL);
});

test('#9993 A115: malformed custom ABI edits cannot overwrite, fetch or delete VA zero', () => {
  const wb = new V6Workbench(null);
  const invalid = [NaN, Infinity, -Infinity, 64.75, -1n, 2n ** 64n, 2 ** 53,
    '', '  ', 'oops', '-1', '0x10000000000000000', '18446744073709551616',
    null, undefined, false, [0], { valueOf: () => 0 }];
  const customAbis = [{ funcVa: '0x0', funcName: 'zero' },
    ...invalid.map(funcVa => ({ funcVa, funcName: 'bad' }))];
  wb.importV2DeltaFields({ customAbis });
  const store = wb.customAbis;
  assert.equal(store.get(0n)?.funcName, 'zero');
  assert.equal(store.size, 1);
  for (const funcVa of invalid) {
    assert.equal(validateCustomAbiSpec({ funcVa }).ok, false);
    assert.throws(() => exportCustomAbiWasm192({ funcVa }), /funcVa/);
    assert.equal(store.set(funcVa, { funcName: 'bad' }).ok, false);
    assert.equal(store.get(funcVa), null);
    assert.equal(store.delete(funcVa), false);
  }
  assert.equal(store.get(0)?.funcName, 'zero');
  assert.equal(store.size, 1);
  for (const [funcVa, expected] of [[0, 0n], ['0', 0n], [0n, 0n], [' 0X42 ', 66n],
    ['+0x42', 66n], ['66', 66n], [Number.MAX_SAFE_INTEGER, 9007199254740991n],
    ['18446744073709551615', 0xffffffffffffffffn], [0xffffffffffffffffn, 0xffffffffffffffffn]]) {
    assert.equal(store.set(funcVa, {}).ok, true);
    const spec = store.get(expected);
    assert.equal(spec.funcVa, expected);
    assert.equal(new DataView(exportCustomAbiWasm192(spec).buffer).getBigUint64(0, true), expected);
  }
});

test('#9993 A01: unknown selectors fail; an alternate replaces only the selected primary file', async () => {
  const script = fileURLToPath(new URL('../docs/audit/repro-pr-9993-a01.mjs', import.meta.url));
  const exec = promisify(execFile);
  const run = (...args) => exec(process.execPath, [script, ...args], {
    cwd: new URL('.', import.meta.url), encoding: 'utf8',
  });
  // Keep each probe in a real, isolated CLI process without starting all seven at once.
  for (const pair of [['777', 'oops'], ['0', '']]) {
    await Promise.all(pair.map(selector => assert.rejects(run(selector), {
      code: 1, stderr: /Unknown audit row/, stdout: '',
    })));
  }
  const [index, module] = await Promise.all([
    run('99', '../index.html'),
    run('100', '../js/ai/interaction/omnibox.js'),
    // Substitute a module without scoreSearchMatch: do not silently test the default.
    assert.rejects(run('100', '../js/sandbox.js'), { code: 1, stderr: /score is not a function/ }),
  ]);
  assert.match(index.stdout, /^A99: PASS 4 checks\s*$/);
  assert.match(module.stdout, /^A100: PASS 12 checks\s*$/);
});
