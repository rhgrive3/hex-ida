import assert from 'node:assert/strict';
import test from 'node:test';
import {
  initHexEngineWasmAsync,
  wasmDecompileArm64Function,
} from '../js/core/hex-engine-bridge.js';

function decompileWords(words, funcName, returnType) {
  const res = wasmDecompileArm64Function({
    words: Uint32Array.from(words),
    baseAddr: 0x4000n,
    autoWasm: true,
    userOverlayOpts: returnType ? { functionPrototype: { name: funcName, returnType } } : null,
    funcName,
  });
  assert.ok(res && typeof res.pseudocode === 'string', `Expected WASM pseudocode for ${funcName}`);
  assert.equal(res.emitterId, 1);
  if (returnType) assert.equal(res.userContextApplied, true);
  return res;
}

// R24 / #10016: MOVI D0,#0 is compatible with both float and double.
// Without a declaration retain both results. With one, the native SSA
// return root must select the requested bank before dead code removal.
function checkPageAndZero(words, name) {
  const unresolved = decompileWords(words, name);
  assert.equal(unresolved.lossFlags, 128);
  assert.match(unresolved.pseudocode, /unresolved GP\/FP return/);
  assert.match(unresolved.pseudocode, /__possible_fp_return\(0\.0\);\s+return unk_4000;/);
  const fp = decompileWords(words, name, 'double');
  assert.equal(fp.lossFlags, 0);
  assert.match(fp.pseudocode, /return 0\.0;/);
  assert.doesNotMatch(fp.pseudocode, /unk_4000|__possible_fp_return/);
  const gp = decompileWords(words, name, 'void*');
  assert.equal(gp.lossFlags, 0);
  assert.match(gp.pseudocode, /return unk_4000;/);
  assert.doesNotMatch(gp.pseudocode, /return 0\.0;|__possible_fp_return/);
  return fp.pseudocode;
}

test('R24: consumed bare ADRP page base in x0 does not override double return (he-032-O2/O3)', async () => {
  await initHexEngineWasmAsync();

  // Straight-line he-032 Site 1 pattern:
  //   adrp x0, #0x4000       (0x90000000)
  //   movi d0, #0x0          (0x2f00e400)
  //   ldr  d6, [x0, #2912]   (0xfd45b006)
  //   fmov d16, d0           (0x1e604010)
  //   ret                    (0xd65f03c0)
  const straightLine = checkPageAndZero(
    [0x90000000, 0x2f00e400, 0xfd45b006, 0x1e604010, 0xd65f03c0],
    'he032_site1',
  );
  assert.match(straightLine, /^double he032_site1\(/m, `Expected double return, got:\n${straightLine}`);
  assert.doesNotMatch(straightLine, /^uint64 he032_site1\(/m);

  // Label-surviving pattern (branch/merge label between adrp+ldr and ret):
  //   adrp x0, #0x4000       (0x90000000)
  //   movi d0, #0x0          (0x2f00e400)
  //   ldr  d6, [x0, #2912]   (0xfd45b006)
  //   cmp  w1, #0            (0x7100003f)
  //   b.eq +8 (merge)        (0x54000040)
  //   fmov d16, d0           (0x1e604010)
  // merge:
  //   fmov d17, d0           (0x1e604011)
  //   ret                    (0xd65f03c0)
  const acrossLabel = checkPageAndZero(
    [0x90000000, 0x2f00e400, 0xfd45b006, 0x7100003f, 0x54000040, 0x1e604010, 0x1e604011, 0xd65f03c0],
    'he032_across_label',
  );
  assert.match(acrossLabel, /^double he032_across_label\(/m, `Expected double return across label, got:\n${acrossLabel}`);
  assert.doesNotMatch(acrossLabel, /^uint64 he032_across_label\(/m);

  // Unambiguous inference: use X8 for the page and FMOV D0,#1.0.
  const inferred = decompileWords([0x90000008, 0x1e6e1000, 0xfd45b106, 0x1e604010, 0xd65f03c0], 'inferred');
  assert.equal(inferred.lossFlags, 0);
  assert.match(inferred.pseudocode, /^double inferred\(void\)\s*\{\s*return 1\.0;/m);
});

test('R24: genuine GPR returns (ADRP+ADD, ADRP+LDR x0/w0, bare unread ADRP, PR #9817 GPR+FP) are preserved', async () => {
  await initHexEngineWasmAsync();

  // 1. ADRP + ADD x0, x0, #0x100; ret -> returns global address in x0 (GPR)
  //   adrp x0, #0x4000       (0x90000000)
  //   add  x0, x0, #0x100    (0x91040000)
  //   ret                    (0xd65f03c0)
  const adrpAdd = decompileWords([0x90000000, 0x91040000, 0xd65f03c0], 'ret_global_addr').pseudocode;
  assert.match(adrpAdd, /return \(void\*\)\(\(uint64_t\)unk_4000 \+ 256\);/);
  assert.match(adrpAdd, /^void\* ret_global_addr\(/m, `Expected GPR return, got:\n${adrpAdd}`);
  assert.doesNotMatch(adrpAdd, /^double ret_global_addr\(/m);

  // 2. ADRP + LDR w0, [x0, #0x100]; ret -> loads global int into w0 (GPR)
  //   adrp x0, #0x4000       (0x90000000)
  //   ldr  w0, [x0, #0x100]  (0xb9410000)
  //   ret                    (0xd65f03c0)
  const adrpLdrW0 = decompileWords([0x90000000, 0xb9410000, 0xd65f03c0], 'ret_global_int').pseudocode;
  assert.match(adrpLdrW0, /return \*\(uint32_t\*\)\(\(uint8_t\*\)unk_4000 \+ 0x100\);/);
  assert.match(adrpLdrW0, /^uint32_t ret_global_int\(/m, `Expected int/GPR return, got:\n${adrpLdrW0}`);
  assert.doesNotMatch(adrpLdrW0, /^double ret_global_int\(/m);

  // 3. Bare unread ADRP x0, #0x4000; ret -> returns 4KiB-aligned page address (GPR)
  //   mov  x1, #1            (0xd2800021)
  //   adrp x0, #0x4000       (0x90000000)
  //   ret                    (0xd65f03c0)
  const bareAdrp = decompileWords([0xd2800021, 0x90000000, 0xd65f03c0], 'ret_page_addr').pseudocode;
  assert.match(bareAdrp, /return unk_4000;/);
  assert.match(bareAdrp, /^void\* ret_page_addr\(/m, `Expected GPR return, got:\n${bareAdrp}`);

  // R24 negative controls: a store of D0 is a live consumer, and
  // an unread page has no evidence of being address scratch.
  const stored = decompileWords(
    [0x90000000, 0x2f00e400, 0xfd45b006, 0xfd000020, 0xd65f03c0], 'stored_zero',
  );
  assert.equal(stored.lossFlags, 0);
  assert.match(stored.pseudocode, /\*a2 = 0\.0;\s+return unk_4000;/);
  const unread = decompileWords([0x90000000, 0x2f00e400, 0x1e604010, 0xd65f03c0], 'unread_page');
  assert.equal(unread.lossFlags, 0);
  assert.match(unread.pseudocode, /void\* unread_page\(void\)\s*\{\s*return unk_4000;/);

  // 4. PR #9817 GPR+FP pattern: x0 defined and survives to ret while d0 was read after def -> GPR
  //   mov  x0, #7            (0xd28000e0)
  //   fmov d0, #1.0          (0x1e6e1000)
  //   fadd d1, d0, d0        (0x1e602801)
  //   str  d1, [x1]          (0xfd000021)
  //   ret                    (0xd65f03c0)
  const pr9817Gpr = decompileWords(
    [0xd28000e0, 0x1e6e1000, 0x1e602801, 0xfd000021, 0xd65f03c0],
    'ret_gpr_with_scratch_fp',
  ).pseudocode;
  assert.match(pr9817Gpr, /return 7;/);
  assert.match(pr9817Gpr, /^int64_t ret_gpr_with_scratch_fp\(/m, `Expected GPR return, got:\n${pr9817Gpr}`);
  assert.doesNotMatch(pr9817Gpr, /^double ret_gpr_with_scratch_fp\(/m);
});
