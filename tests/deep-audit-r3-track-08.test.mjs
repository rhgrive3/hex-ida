import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import vm from 'node:vm';
import { fileURLToPath } from 'node:url';

import { getHexEngineExports } from '../js/core/hex-engine-wasm.js';
import { wasmDecompileArm64Function } from '../js/core/hex-engine-bridge.js';
import { liftArm64eEffects } from '../js/targets/architecture/arm64e/effects.js';

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

// R3-T8-1: wasmDecompileArm64Function's ObjC fallback retry must allocate from
// the engine scratch arena (allocEngineScratch / hex_engine_scratch_alloc),
// never from the un-reset identity arena (allocScratch / hex_identity_alloc).
test('R3-T8-1: wasmDecompileArm64Function ObjC fallback retry uses allocEngineScratch and succeeds when hex_identity_alloc is full', () => {
  const src = fs.readFileSync(path.join(REPO_ROOT, 'js/core/hex-engine-bridge.js'), 'utf8');
  const fnStart = src.indexOf('export function wasmDecompileArm64Function(');
  const fnEnd = src.indexOf('\nfunction allocEngineScratch(', fnStart + 1);
  assert.ok(fnStart >= 0 && fnEnd > fnStart, 'wasmDecompileArm64Function must exist');
  const fnBody = src.slice(fnStart, fnEnd);

  assert.doesNotMatch(
    fnBody,
    /\ballocScratch\s*\(/,
    'wasmDecompileArm64Function must not call allocScratch() (un-reset hex_identity arena)',
  );
  // #10195: the retry now shares the UTF-8 writer. Verify both sides
  // of the call so switching the writer to the identity arena still fails.
  assert.match(fnBody, /const fallback = writeUtf8ToScratch\(ex, fallbackIdent\);/);
  assert.match(fnBody, /hex_engine_decompile_arm64\(\s*wordsPtr,\s*count,\s*BigInt\(baseAddr\),\s*fallback\.ptr,\s*fallback\.len,/);
  const writer = src.match(/function writeUtf8ToScratch\(ex, str\) \{[\s\S]*?\n\}/)?.[0];
  assert.ok(writer, 'shared UTF-8 writer must exist');
  assert.doesNotMatch(writer, /\ballocScratch\s*\(/);
  assert.match(writer, /const ptr = allocEngineScratch\(ex, len \+ 1\);/);
  assert.match(writer, /return \{ ptr, len \};/);

  // Real WASM verification: exhaust hex_identity_alloc completely so any call
  // to allocScratch() would return 0, then verify both engine scratch
  // allocation and wasmDecompileArm64Function(allowGeneralObjcWasm: true) succeed.
  const ex = getHexEngineExports();
  assert.ok(ex && typeof ex.hex_identity_alloc === 'function' && typeof ex.hex_engine_scratch_alloc === 'function');
  try {
    ex.hex_identity_reset();
    while (ex.hex_identity_alloc(65536)) { /* drain arena */ }
    while (ex.hex_identity_alloc(16)) { /* drain tail */ }
    assert.equal(ex.hex_identity_alloc(16), 0, 'hex_identity_alloc must be exhausted');

    const res = wasmDecompileArm64Function({
      words: new Uint32Array([0xd2800540, 0xd65f03c0]), // mov x0, #42; ret
      baseAddr: 0x1000n,
      funcName: '-[MyClass doThing:]',
      allowGeneralObjcWasm: true,
    });
    assert.ok(res && typeof res.pseudocode === 'string' && res.pseudocode.length > 0);
    assert.ok(ex.hex_engine_scratch_alloc(32) > 0, 'engine scratch arena remains usable for ObjC fallback retry');
  } finally {
    ex.hex_identity_reset();
  }
});

// R3-T8-2: capstone-disasm-worker.js arm64PauthLrFallback must decode rm === 31
// as 'xzr' (not 'x31') for RETAASPPCR / RETABSPPCR so liftArm64eEffects()
// recovers return control flow cleanly.
test('R3-T8-2: capstone-disasm-worker decodes RETAASPPCR/RETABSPPCR XZR as xzr and lifts to return effect', async () => {
  const source = fs.readFileSync(path.join(REPO_ROOT, 'js/platform/capstone-disasm-worker.js'), 'utf8');
  const posted = [];
  const mem = new Map();
  let nextPtr = 0x1000;
  const CS_INSN_STRUCT = 240;
  const OFF_SIZE = 16;
  const OFF_MNEMONIC = 42;
  const OFF_OP_STR = 74;

  const sandbox = {
    importScripts() {},
    MCapstone: async () => ({
      ARCH_ARM64: 1,
      MODE_ARM: 0,
      MODE_LITTLE_ENDIAN: 0,
      OPT_SKIPDATA: 1,
      OPT_ON: 1,
      _malloc(size) {
        const p = nextPtr;
        nextPtr += Math.max(16, (size + 15) & ~15);
        return p;
      },
      _free() {},
      ccall(name, _ret, _types, args) {
        if (name === 'cs_open') {
          mem.set(args[2], 1);
          return 0;
        }
        if (name === 'cs_disasm') {
          const byteLen = args[2];
          const outPtr = args[5];
          const count = Math.floor(byteLen / 4);
          const base = 0x8000;
          mem.set(outPtr, base);
          for (let i = 0; i < count; i += 1) {
            const p = base + i * CS_INSN_STRUCT;
            mem.set(p + OFF_SIZE, 4);
            mem.set(p + OFF_MNEMONIC, '.byte');
            mem.set(p + OFF_OP_STR, '0xff');
          }
          return count;
        }
        return 0;
      },
      getValue(ptr) {
        return mem.get(ptr) ?? 0;
      },
      writeArrayToMemory() {},
      UTF8ToString(ptr) {
        return String(mem.get(ptr) ?? '');
      },
    }),
    self: {
      location: { href: 'https://example.invalid/js/platform/capstone-disasm-worker.js' },
      postMessage(msg) { posted.push(msg); },
    },
    URL,
    BigInt,
    Uint8Array,
    Map,
    Set,
    Promise,
    Error,
    Math,
    Number,
    String,
    Object,
    Array,
    globalThis: {},
  };
  sandbox.globalThis = sandbox;
  vm.runInNewContext(source, sandbox, { filename: 'js/platform/capstone-disasm-worker.js' });

  // 0xd65f0bff = RETAASPPCR XZR
  // 0xd65f0fff = RETABSPPCR XZR
  // 0xd65f0bfc = RETAASPPCR X28
  const bytes = new Uint8Array([
    0xff, 0x0b, 0x5f, 0xd6,
    0xff, 0x0f, 0x5f, 0xd6,
    0xfc, 0x0b, 0x5f, 0xd6,
  ]);
  sandbox.self.onmessage({
    data: { t: 'decode', id: 1, architecture: 'arm64', address: 0x2000, bytes },
  });

  // Allow async worker queue to finish
  for (let i = 0; i < 20 && posted.length === 0; i += 1) {
    await new Promise((r) => setTimeout(r, 5));
  }

  assert.equal(posted.length, 1, 'worker must post decode response');
  assert.equal(posted[0].ok, true);
  const insns = posted[0].instructions;
  assert.equal(insns.length, 3);

  assert.equal(insns[0].mnemonic, 'retaasppcr');
  assert.equal(insns[0].opStr, 'xzr');
  assert.equal(insns[1].mnemonic, 'retabsppcr');
  assert.equal(insns[1].opStr, 'xzr');
  assert.equal(insns[2].mnemonic, 'retaasppcr');
  assert.equal(insns[2].opStr, 'x28');

  // Verify downstream arm64e lifter accepts the decoded instructions as valid returns
  for (let i = 0; i < 2; i += 1) {
    const lifted = liftArm64eEffects({
      mnemonic: insns[i].mnemonic,
      opStr: insns[i].opStr,
      address: insns[i].address,
      instructionId: `r3-t8-2:${i}`,
      mode: 'arm64e',
    });
    assert.equal(lifted.completeness, 'exact-with-intrinsic', `${insns[i].mnemonic} xzr must lift cleanly`);
    assert.equal(lifted.controlEffect.kind, 'return', `${insns[i].mnemonic} xzr must preserve return controlEffect`);
  }
});
