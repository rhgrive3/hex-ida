import test from 'node:test';
import assert from 'node:assert/strict';

import { buildSemanticModel } from '../../js/blocks.js';
import { decompile } from '../../js/decompile.js';
import { createAppAnalysisQueryAdapter } from '../../js/analysis/query/app-adapter.js';
import { resetHexEngineForTest } from '../../js/core/hex-engine-bridge.js';

function makeArm64Fixture(entries, extra = {}) {
  const base = extra.baseAddr ?? 0x10000n;
  const raw = entries.map((entry, row) => ({
    row,
    address: entry.address !== undefined ? entry.address : base + BigInt(row * 4),
    mn: entry.mn,
    ops: entry.ops ?? '',
    ...(entry.word !== undefined ? { word: entry.word >>> 0 } : {}),
  }));
  const rowOfAddress = (addr) => {
    try {
      const target = BigInt(addr);
      const found = raw.find((r) => r.address != null && BigInt(r.address) === target);
      return found ? found.row : null;
    } catch {
      return null;
    }
  };
  const addrOfRow = (row) => raw[row]?.address ?? null;
  const opts = {
    startRow: 0,
    endRow: raw.length - 1,
    addr: base,
    arch: extra.arch ?? 'arm64',
    name: extra.name ?? 'sub_10000',
    rowOfAddress,
    addrOfRow,
    symbolFor: () => null,
    ...extra,
  };
  const model = buildSemanticModel(raw, opts);
  for (let i = 0; i < raw.length; i += 1) {
    if (raw[i].word !== undefined && model.instructions?.[i]) {
      model.instructions[i].word = raw[i].word;
    }
    if (entries[i].address !== undefined && model.instructions?.[i]) {
      model.instructions[i].address = entries[i].address;
    }
  }
  model.arch = opts.arch;
  model.name = opts.name;
  return { model, opts };
}

function makeX86_64Fixture(entries, extra = {}) {
  const base = extra.baseAddr ?? 0x401000n;
  let cursor = base;
  const raw = entries.map((entry, row) => {
    const rawBytes = entry.rawBytes instanceof Uint8Array
      ? entry.rawBytes
      : new Uint8Array(entry.rawBytes);
    const address = entry.address !== undefined ? entry.address : cursor;
    cursor = BigInt(address) + BigInt(rawBytes.length);
    return {
      row,
      address,
      rawBytes,
      mn: entry.mn,
      ops: entry.ops ?? '',
    };
  });
  const rowOfAddress = (addr) => {
    try {
      const target = BigInt(addr);
      const found = raw.find((r) => r.address != null && BigInt(r.address) === target);
      return found ? found.row : null;
    } catch {
      return null;
    }
  };
  const addrOfRow = (row) => raw[row]?.address ?? null;
  const opts = {
    startRow: 0,
    endRow: raw.length - 1,
    addr: base,
    arch: 'x86_64',
    name: extra.name ?? 'sub_401000',
    rowOfAddress,
    addrOfRow,
    symbolFor: () => null,
    ...extra,
  };
  const model = buildSemanticModel(raw, opts);
  for (let i = 0; i < raw.length; i += 1) {
    if (model.instructions?.[i]) {
      model.instructions[i].rawBytes = raw[i].rawBytes;
      model.instructions[i].address = raw[i].address;
      model.instructions[i].arch = 'x86_64';
    }
  }
  model.arch = 'x86_64';
  model.name = opts.name;
  return { model, opts };
}

test('decompile() sets engine="wasm" for ARM64, x86_64, and aborted WASM paths', () => {
  const { model: armModel, opts: armOpts } = makeArm64Fixture([
    { mn: 'add', ops: 'w0, w0, w1', word: 0x0b010000 },
    { mn: 'ret', ops: '', word: 0xd65f03c0 },
  ]);
  const armRes = decompile(armModel, armOpts);
  assert.equal(armRes.engine, 'wasm');
  assert.equal(armRes.fallbackReason, undefined);

  const { model: x86Model, opts: x86Opts } = makeX86_64Fixture([
    { mn: 'lea', ops: 'eax, [rdi + rsi]', rawBytes: [0x8d, 0x04, 0x37] },
    { mn: 'ret', ops: '', rawBytes: [0xc3] },
  ]);
  const x86Res = decompile(x86Model, x86Opts);
  assert.equal(x86Res.engine, 'wasm');
  assert.equal(x86Res.fallbackReason, undefined);

  const abortedRes = decompile(armModel, { ...armOpts, shouldAbort: () => true });
  assert.equal(abortedRes.engine, 'wasm');
  assert.equal(abortedRes.aborted, true);
  assert.equal(abortedRes.fallbackReason, undefined);
});

test('decompile() sets engine="canonical" when model.__canonicalDecompiler is present', () => {
  const model = {
    __canonicalDecompiler: {
      pseudocode: 'int foo(void) { return 0; }',
      lines: [{ text: 'int foo(void) { return 0; }' }],
      warnings: [],
      evidence: [],
    },
  };
  const res = decompile(model);
  assert.equal(res.engine, 'canonical');
  assert.equal(res.fallbackReason, undefined);
  assert.equal(res.pseudocode, 'int foo(void) { return 0; }');
});

test('decompile() sets engine="js" and fallbackReason="wasm_unavailable" when WASM is unavailable', () => {
  const { model, opts } = makeArm64Fixture([
    { mn: 'add', ops: 'w0, w0, w1', word: 0x0b010000 },
    { mn: 'ret', ops: '', word: 0xd65f03c0 },
  ]);

  const origWebAssembly = globalThis.WebAssembly;
  resetHexEngineForTest();
  globalThis.WebAssembly = null;
  try {
    const res = decompile(model, opts);
    assert.equal(res.engine, 'js');
    assert.equal(res.fallbackReason, 'wasm_unavailable');
  } finally {
    globalThis.WebAssembly = origWebAssembly;
    resetHexEngineForTest();
  }
});

test('decompile() sets engine="js" with exact fallbackReason for wasm_disabled, missing_arm64_words, legacy, proof_mode, and unsupported arch', () => {
  const { model, opts } = makeArm64Fixture([
    { mn: 'add', ops: 'w0, w0, w1', word: 0x0b010000 },
    { mn: 'ret', ops: '', word: 0xd65f03c0 },
  ]);

  const disabledRes = decompile(model, { ...opts, _engine: 'js' });
  assert.equal(disabledRes.engine, 'js');
  assert.equal(disabledRes.fallbackReason, 'wasm_disabled');

  const legacyRes = decompile(model, { ...opts, forceLegacyDecompiler: true });
  assert.equal(legacyRes.engine, 'js');
  assert.equal(legacyRes.fallbackReason, 'legacy_or_no_semantic_ir');

  const proofRes = decompile(model, { ...opts, phase8PrepareProof: true });
  assert.equal(proofRes.engine, 'js');
  assert.equal(proofRes.fallbackReason, 'proof_mode');

  const { model: noWordsModel, opts: noWordsOpts } = makeArm64Fixture([
    { mn: 'add', ops: 'w0, w0, w1' },
    { mn: 'ret', ops: '' },
  ]);
  const missingWordsRes = decompile(noWordsModel, noWordsOpts);
  assert.equal(missingWordsRes.engine, 'js');
  assert.equal(missingWordsRes.fallbackReason, 'missing_arm64_words');

  const { model: riscvModel, opts: riscvOpts } = makeArm64Fixture([
    { mn: 'ret', ops: '' },
  ], { arch: 'riscv64' });
  const unsupportedArchRes = decompile(riscvModel, riscvOpts);
  assert.equal(unsupportedArchRes.engine, 'js');
  assert.equal(unsupportedArchRes.fallbackReason, 'non_arm64_arch:riscv64');
});

test('JS selector-stub tail fallback with unbound method ABI cannot publish as complete', async () => {
  // Real Mach-O wrapper's one-word direct tail and resolved selector stub.
  const baseAddr = 0x1018bb444n;
  const target = 0x101aebb60n;
  const stub = '_objc_msgSend$generateNumberWithMajor:minor:micro:';
  const fixture = (symbol) => makeArm64Fixture(
    [{ mn: 'b', ops: '#0x101aebb60', word: 0x1408c1c7 }], {
      baseAddr,
      name: '-[LCNotificationVersion checkAndGenerateNumberWithMajor:minor:micro:]',
      symbolFor: (address) => address === target ? symbol : null,
    });
  const publish = (value) => createAppAnalysisQueryAdapter({ getDecompile: async () => value })
    .decompile(null, baseAddr);

  for (const forceLegacyDecompiler of [false, true]) {
    const { model, opts } = fixture(stub);
    assert.equal(model.calls[0]?.target, target);
    assert.equal(model.calls[0]?.name, stub);
    const res = decompile(model, { ...opts, _engine: 'js', forceLegacyDecompiler });
    assert.equal(res.engine, 'js');
    assert.match(res.pseudocode, /generateNumberWithMajor:/);
    const out = await publish(res);
    assert.equal(out.status.completeness, 'partial');
    assert.ok(out.status.lossReasons.includes('unknown-call-arguments'));
    assert.equal(out.value.pseudocode, res.pseudocode);
  }

  // The same machine word is not evidence of ObjC dispatch in a different image.
  const { model, opts } = fixture('_ordinary_target');
  const control = await publish(decompile(model, { ...opts, _engine: 'js' }));
  assert.ok(!control.status.lossReasons?.includes('unknown-call-arguments'));
});

test('JS fallback also marks ordinary BL to a selector stub partial', async () => {
  const target = 0x101aebb60n;
  const stub = '_objc_msgSend$generateNumberWithMajor:minor:micro:';
  // Real update-method LDP/LDR/BL sequence, with a local RET to bound
  // this focused call-site fixture. It is not a whole-method substitute.
  const { model, opts } = makeArm64Fixture([
    { mn: 'ldp', ops: 'x2, x3, [x0, #8]', word: 0xa9408c02 },
    { mn: 'ldr', ops: 'x4, [x0, #0x18]', word: 0xf9400c04 },
    { mn: 'bl', ops: '#0x101aebb60', word: 0x9408c1ac },
    { mn: 'ret', word: 0xd65f03c0 },
  ], {
    baseAddr: 0x1018bb4a8n,
    symbolFor: (address) => address === target ? stub : null,
  });
  assert.equal(model.calls[0]?.target, target);
  assert.equal(model.calls[0]?.name, stub);
  const res = decompile(model, { ...opts, _engine: 'js' });
  assert.equal(res.engine, 'js');
  assert.match(res.pseudocode, /generateNumberWithMajor:/);
  const out = await createAppAnalysisQueryAdapter({ getDecompile: async () => res }).decompile(null, opts.addr);
  assert.equal(out.status.completeness, 'partial');
  assert.ok(out.status.lossReasons.includes('unknown-call-arguments'));
  assert.equal(out.value.pseudocode, res.pseudocode);
});
