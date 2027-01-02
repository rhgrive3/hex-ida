import test from 'node:test';
import assert from 'node:assert/strict';

import { buildSemanticModel, makeInstruction } from '../../js/blocks.js';
import { NoteStore } from '../../js/names.js';
import { decompile } from '../../js/decompile.js';
import { decompileSemantic } from '../../js/decompiler/semantic-core.js';
import { analyzeSemanticFunction } from '../../js/analysis/semantic-function.js';
import { createAppAnalysisQueryAdapter } from '../../js/analysis/query/app-adapter.js';
import { checkAliasReceiver } from '../../tools/decompiler/quality/alias-word-oracle.mjs';
import { buildCTranslationUnit } from '../../js/analysis/query/translation-unit.js';
import { resetHexEngineForTest, wasmDecompileArm64Function } from '../../js/core/hex-engine-bridge.js';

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

test('#10201 ARM64 IR v2 recognizes imported selector stubs before sanitizing call names', () => {
  // mov x0, #1; mov x1, #2; mov x2, #3; bl 0x10100; ret
  const words = Uint32Array.of(0xd2800020, 0xd2800041, 0xd2800062, 0x9400003d, 0xd65f03c0);
  const emit = (symbol) => {
    const result = wasmDecompileArm64Function({
      words, baseAddr: 0x10000n, funcName: 'caller',
      symbolFor: (address) => address === 0x10100n ? symbol : null,
    });
    assert.equal(result?.emitterId, 1, symbol);
    return result.pseudocode;
  };

  assert.match(emit('imp___stubs___objc_msgSend$foo@GLIBC_2.17'), /imp___stubs___objc_msgSend_foo\(1, 2, 3\);/);
  const direct = emit('_objc_msgSend$foo:');
  assert.match(direct, /\[1 foo:3\]/);
  for (const symbol of ['imp___stubs___objc_msgSend$foo:', 'imp___stubs__objc_msgSend$foo:']) {
    assert.equal(emit(symbol), direct, symbol);
  }
  for (const symbol of [
    'imp___stubs___objc_msgSend$', 'imp___stubs___objc_msgSend$foo@GLIBC_2.17',
    'imp___stubs___objc_msgSend$fo o:', 'imp___stubs___objc_msgSend_wrapper$foo:',
    'imp___stubs___objc_msgSend', 'imp___stubs___ordinary',
  ]) {
    const text = emit(symbol);
    assert.doesNotMatch(text, /\[1 /, symbol);
    assert.match(text, /\(1, 2, 3\);/, symbol);
  }
});

test('#10201 ARM64 selector stub supplies x1 when only x0 and x2 are prepared', () => {
  // mov x0, #1; mov x2, #3; bl 0x10100; ret
  const words = Uint32Array.of(0xd2800020, 0xd2800062, 0x9400003e, 0xd65f03c0);
  for (const symbol of ['imp___stubs___objc_msgSend$foo:', '_objc_msgSend$foo:']) {
    const result = wasmDecompileArm64Function({
      words, baseAddr: 0x10000n, funcName: 'caller',
      symbolFor: (address) => address === 0x10100n ? symbol : null,
    });
    assert.equal(result?.emitterId, 1, symbol);
    assert.match(result.pseudocode, /\[1 foo:3\]/);
    assert.equal(result.completeness, 'partial');
    assert.ok(result.lossReasons.includes('unknown-call-arguments'));
  }
});

test('#10201 ARM64 selector stubs retain a forwarded receiver for B and BL', () => {
  for (const words of [
    Uint32Array.of(0xd2800062, 0x1400003f), // mov x2, #3; b 0x10100
    Uint32Array.of(0xa9bf7bfd, 0xd2800062, 0x9400003e, 0xa8c17bfd, 0xd65f03c0),
  ]) {
    for (const symbol of ['imp___stubs___objc_msgSend$foo:', '_objc_msgSend$foo:']) {
      const result = wasmDecompileArm64Function({
        words, baseAddr: 0x10000n, funcName: 'caller',
        symbolFor: (address) => address === 0x10100n ? symbol : null,
      });
      assert.equal(result?.emitterId, 1, symbol);
      assert.match(result.pseudocode, /\[a1 foo:3\]/);
      assert.equal(result.completeness, 'partial');
      assert.ok(result.lossReasons.includes('unknown-call-arguments'));
    }
  }
});

test('#10201 manual ARM64 JS keeps imported selector receivers and reports an unbound ABI', () => {
  const emit = (symbol, extra = {}) => {
    const { model, opts } = makeArm64Fixture([
      { mn: 'mov', ops: 'x0, #1', word: 0xd2800020 },
      { mn: 'mov', ops: 'x1, #2', word: 0xd2800041 },
      { mn: 'mov', ops: 'x2, #3', word: 0xd2800062 },
      { mn: 'bl', ops: '#0x10100', word: 0x9400003d },
      { mn: 'ret', word: 0xd65f03c0 },
    ], { name: 'caller', symbolFor: (address) => address === 0x10100n ? symbol : null });
    const result = decompile(model, { ...opts, _engine: 'js', ...extra });
    assert.equal(result.engine, 'js');
    return result;
  };
  for (const symbol of ['imp___stubs___objc_msgSend$foo:', 'imp___stubs__objc_msgSend$foo:']) {
    const result = emit(symbol);
    assert.match(result.pseudocode, /\[1 foo:3\]/);
    assert.equal(result.completeness, 'partial');
    assert.ok(result.lossReasons.includes('unknown-call-arguments'));
    assert.match(emit(symbol, { objcSyntax: 'c' }).pseudocode, /objc_msgSend\(1, "foo:", 3\)/);
  }
  for (const prefix of ['_', 'imp___stubs__', 'imp___stubs___']) {
    for (const dispatch of ['objc_msgSendSuper', 'objc_msgSendSuper2']) {
      const symbol = prefix + dispatch + '$foo:';
      const result = emit(symbol, { objcSyntax: 'c' });
      assert.ok(result.pseudocode.includes(dispatch + '(1, "foo:", 3)'), symbol + '\n' + result.pseudocode);
    }
  }
  assert.match(emit('imp___stubs___objc_msgSend$objc_msgSendSuper2:', { objcSyntax: 'c' }).pseudocode,
    /objc_msgSend\(1, "objc_msgSendSuper2:", 3\)/);
  for (const suffix of ['$', '$foo@GLIBC_2.17', '$foo:bar', '_wrapper$foo:']) {
    const result = emit('imp___stubs___objc_msgSend' + suffix);
    assert.match(result.pseudocode, /imp___stubs___objc_msgSend\w*\(\/\* arguments unknown \*\/\)/, suffix);
  }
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

  for (const prefix of ['_objc_msgSend', '_objc_msgSendSuper', '_objc_msgSendSuper2']) {
    const name = stub.replace('_objc_msgSend', prefix);
    for (const forceLegacyDecompiler of [false, true]) {
    const { model, opts } = fixture(name);
    assert.equal(model.calls[0]?.target, target);
    assert.equal(model.calls[0]?.name, name);
    const res = decompile(model, { ...opts, _engine: 'js', forceLegacyDecompiler });
    assert.equal(res.engine, 'js');
    assert.match(res.pseudocode, /generateNumberWithMajor:/);
    const out = await publish(res);
    assert.equal(out.status.completeness, 'partial');
    assert.ok(out.status.lossReasons.includes('unknown-call-arguments'));
    assert.equal(out.value.pseudocode, res.pseudocode);
  }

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

test('JS keeps an opaque ARM64 direct branch visible and partial', async () => {
  const baseAddr = 0x1018bb444n;
  const target = 0x101aebd00n;
  const bare = [{ mn: 'b', ops: '#0x101aebd00', word: 0x1408c22f }];
  const conditional = [
    { mn: 'cbz', ops: 'x0, #0x1018bb44c', word: 0xb4000040 },
    { mn: 'b', ops: '#0x101aebd00', word: 0x1408c22e },
    { mn: 'mov', ops: 'x0, #5', word: 0xd28000a0 },
    { mn: 'ret', word: 0xd65f03c0 },
  ];
  for (const [name, entries] of [['opaque_b', bare], ['opaque_arm', conditional]]) {
    const { model, opts } = makeArm64Fixture(entries, { baseAddr, name });
    assert.equal(model.calls[0]?.target, target);
    assert.equal(model.calls[0]?.name, null);
    const res = decompile(model, { ...opts, _engine: 'js' });
    assert.equal(res.engine, 'js');
    assert.match(res.pseudocode, /external branch to 0x101aebd00/i);
    assert.doesNotMatch(res.pseudocode, /(?:return\s+)?sub_101aebd00\s*\(/i);
    const out = await createAppAnalysisQueryAdapter({ getDecompile: async () => res }).decompile(null, baseAddr);
    assert.equal(out.status.completeness, 'partial');
    assert.ok(out.status.lossReasons.includes('opaque-external-branch'));
    assert.equal(out.value.pseudocode, res.pseudocode);

    const canonical = analyzeSemanticFunction({
      architecture:'arm64', platform:'linux', abiId:'aapcs64', name,
      binaryId:'opaque-branch-test', sliceId:'a64', decoderSemanticVersion:'legacy-model-decoder-v1',
      dataEndianness:'little', instructionEndianness:'little',
      instructions:entries.map((entry, row) => {
        const address = baseAddr + 4n * BigInt(row);
        return { ...makeInstruction({ ...entry, row, address }), word:entry.word, size:4, length:4,
          origin:{ virtualRanges:[{ sliceId:'a64', start:address, length:4 }] } };
      }),
    }, { _engine:'js' }).decompiler;
    assert.equal(canonical.completeness, 'partial');
    assert.ok(canonical.lossReasons.includes('opaque-external-branch'));
    assert.match(canonical.pseudocode, /external branch to 0x101aebd00/i);
    assert.match(canonical.pseudocode, /__hex_unresolved_external_branch\(\);/);
    const unit = buildCTranslationUnit([{ ...canonical, name, address:baseAddr }]);
    assert.equal(unit.completeness, 'partial');
    assert.doesNotMatch(unit.source ?? unit.text ?? '', /__hex_unresolved_external_branch\s*\(/);
  }
});

test('translation unit ignores unresolved-branch marker spellings inside string and comment tokens', () => {
  const signature = 'uint64_t literal_marker(void)';
  const pseudocode = signature + ' { /* __hex_unresolved_external_branch(); */ return sizeof("__hex_unresolved_external_branch()"); }';
  const unit = buildCTranslationUnit([{ name:'literal_marker', signature, pseudocode }]);
  assert.equal(unit.functions[0].syntaxOnly, false);
});

test('JS does not print an exact outside target from truncated ARM64 B bytes', async () => {
  const { model, opts } = makeArm64Fixture([{ mn:'b', ops:'#0x2000' }], { baseAddr:0x1000n });
  model.instructions[0].rawBytes = Uint8Array.of(0x00, 0x04, 0x00);
  const res = decompile(model, { ...opts, _engine:'js' });
  const dto = await createAppAnalysisQueryAdapter({ getDecompile:async () => res }).decompile(null, opts.addr);
  assert.equal(dto.status.completeness, 'partial');
  assert.match(dto.value.pseudocode, /external branch target unverified/);
  assert.doesNotMatch(dto.value.pseudocode, /2000/);
});

test('JS does not promote an unverified external B to a known named call', async () => {
  for (const [encoded, rawBytes] of [
    [{}, Uint8Array.of(0x00, 0x04, 0x00)],
    [{ word:0x14000400 }, Uint8Array.of(0x01, 0x04, 0x00, 0x14)],
  ]) {
    const { model, opts } = makeArm64Fixture([{ mn:'b', ops:'#0x2000', ...encoded }], {
      baseAddr:0x1000n, symbolFor:(address) => address === 0x2000n ? 'malloc' : null,
    });
    assert.equal(model.calls[0]?.name, 'malloc');
    model.instructions[0].rawBytes = rawBytes;
    const res = decompile(model, { ...opts, _engine:'js' });
    const dto = await createAppAnalysisQueryAdapter({ getDecompile:async () => res }).decompile(null, opts.addr);
    assert.equal(dto.status.completeness, 'partial');
    assert.ok(dto.status.lossReasons.includes('opaque-external-branch'));
    assert.match(dto.value.pseudocode, /external branch target unverified/);
    assert.doesNotMatch(dto.value.pseudocode, /2000|malloc\s*\(/);
  }
});

test('JS direct branch still retains proven in-function and named-library control', async () => {
  const baseAddr = 0x1018bb444n;
  const target = 0x101aebd00n;
  for (const [name, entries, symbolFor, expected] of [
    ['named_malloc', [
      { mn: 'mov', ops: 'x0, #0x40', word: 0xd2800800 },
      { mn: 'b', ops: '#0x101aebd00', word: 0x1408c22e },
    ], (addr) => addr === target ? 'malloc' : null, /return\s+malloc\(64\)/],
    ['internal_b', [
      { mn: 'mov', ops: 'x0, #9', word: 0xd2800120 },
      { mn: 'b', ops: '#0x1018bb44c', word: 0x14000001 },
      { mn: 'add', ops: 'x0, x0, #0x30', word: 0x9100c000 },
      { mn: 'ret', word: 0xd65f03c0 },
    ], () => null, /return\s+57;/],
  ]) {
    const { model, opts } = makeArm64Fixture(entries, { baseAddr, name, symbolFor });
    const res = decompile(model, { ...opts, _engine: 'js' });
    assert.match(res.pseudocode, expected);
    const out = await createAppAnalysisQueryAdapter({ getDecompile: async () => res }).decompile(null, baseAddr);
    assert.equal(out.status.completeness, 'complete');
    assert.ok(!out.status.lossReasons?.includes('opaque-external-branch'));
  }
});

test('a named ARM64 tail target with unknown arity is still partial', async () => {
  const target = 0x101aebd00n;
  const { model, opts } = makeArm64Fixture(
    [{ mn:'b', ops:'#0x101aebd00', word:0x1408c22f }],
    { baseAddr:0x1018bb444n, symbolFor:(address) => address === target ? 'named_untyped_target' : null },
  );
  const res = decompile(model, { ...opts, _engine:'js' });
  assert.match(res.pseudocode, /named_untyped_target\(\/\* arguments unknown \*\/\)/);
  const dto = await createAppAnalysisQueryAdapter({ getDecompile:async () => res }).decompile(null, opts.addr);
  assert.equal(dto.status.completeness, 'partial');
  assert.ok(dto.status.lossReasons.includes('unknown-tail-call-arguments'));
});

test('explicit ARM64 wide integer ABI keeps normal, legacy and canonical C diagnostic-only', async () => {
  const baseAddr = 0x10000n;
  const target = 0x10100n;
  const loss = 'unmodeled-arm64-wide-integer-return';
  const publish = (value) => createAppAnalysisQueryAdapter({ getDecompile:async () => value }).decompile(null, baseAddr);
  const ret = { mn:'ret', word:0xd65f03c0 };
  for (const [name, entries] of [
    ['wide_bl', [{ mn:'bl', ops:'#0x10100', word:0x94000040 }, ret]],
    ['wide_ret', [{ mn:'mov', ops:'x0, #3', word:0xd2800060 }, { mn:'mov', ops:'x1, #7', word:0xd28000e1 }, ret]],
    ['wide_tail', [{ mn:'b', ops:'#0x10100', word:0x14000040 }]],
  ]) {
    const functionPrototype = { name, returnType:'unsigned __int128', params:[] };
    const callPrototypeFor = (a) => a === target ? { returnType:'unsigned __int128', args:[], arity:0 } : null;
    const { model, opts } = makeArm64Fixture(entries, {
      baseAddr, name, symbolFor:(a) => a === target ? 'target' : null, callPrototypeFor,
    });
    for (const legacy of [{}, { forceLegacyDecompiler:true }, { semanticIR:false }]) {
      const value = decompile(model, { ...opts, ...legacy, _engine:'js', functionPrototype });
      const dto = await publish(value);
      assert.equal(dto.status.completeness, 'partial', name);
      assert.ok(dto.status.lossReasons.includes(loss), name);
      assert.equal(dto.value.pseudocode, value.pseudocode);
    }
    const canonical = analyzeSemanticFunction({
      architecture:'arm64', platform:'linux', abiId:'aapcs64', name,
      binaryId:'wide-return-test', sliceId:'a64', decoderSemanticVersion:'legacy-model-decoder-v1',
      dataEndianness:'little', instructionEndianness:'little', functionPrototype, callPrototypeFor,
      instructions:entries.map((entry, row) => {
        const address = baseAddr + 4n * BigInt(row);
        return { ...makeInstruction({ ...entry, row, address }), word:entry.word, size:4, length:4,
          origin:{ virtualRanges:[{ sliceId:'a64', start:address, length:4 }] } };
      }),
    }, { _engine:'js' }).decompiler;
    assert.equal(canonical.completeness, 'partial', name);
    const dto = await publish(canonical);
    assert.equal(dto.status.completeness, 'partial', name);
    assert.ok(dto.status.lossReasons.includes(loss), name);
  }

  const { model, opts } = makeArm64Fixture([{ mn:'mov', ops:'x0, #3', word:0xd2800060 }, ret]);
  for (const returnType of ['uint64_t', 'unsigned __int128 *', 'const unsigned __int128 *',
    '__int128 * const', 'const __uint128_t*']) {
    const dto = await publish(decompile(model, { ...opts, _engine:'js', functionPrototype:{ returnType } }));
    assert.equal(dto.status.completeness, 'complete', returnType);
  }
  const metadataModel = { ...model, functionPrototype:{ returnType:'__uint128_t' } };
  const metadataDto = await publish(decompile(metadataModel, { ...opts, _engine:'js' }));
  assert.equal(metadataDto.status.completeness, 'partial');
  assert.ok(metadataDto.status.lossReasons.includes(loss));

  const snapshot = {
    __canonicalArchitectureId:'arm64',
    __canonicalDecompiler:{ pseudocode:'void example(void);', completeness:'truncated', lossReasons:['old-loss'] },
  };
  const dto = await publish(decompile(snapshot, { functionPrototype:{ returnType:'__int128' } }));
  assert.equal(dto.status.completeness, 'truncated');
  assert.deepEqual(dto.status.lossReasons, ['old-loss', loss]);
  assert.deepEqual(snapshot.__canonicalDecompiler.lossReasons, ['old-loss']);
});

test('ARM64 wide return preserves loss reasons from both producer status shapes', async () => {
  const pseudocode = '__int128 example(void) { return 3; }';
  const loss = 'unmodeled-arm64-wide-integer-return';
  for (const [top, nested, expected] of [
    [undefined, ['old-loss'], ['old-loss', loss]],
    [['top-loss', 'shared-loss'], ['shared-loss', 'nested-loss'], ['top-loss', 'shared-loss', 'nested-loss', loss]],
  ]) {
    const snapshot = Object.freeze({
      pseudocode,
      ...(top ? { lossReasons:Object.freeze(top) } : {}),
      status:Object.freeze({ completeness:'truncated', lossReasons:Object.freeze(nested) }),
    });
    const result = decompile({ __canonicalArchitectureId:'arm64', __canonicalDecompiler:snapshot }, {
      functionPrototype:{ returnType:'__int128' },
    });
    assert.equal(result.pseudocode, pseudocode);
    assert.deepEqual(result.lossReasons, expected);
    assert.equal(result.status, snapshot.status);
    const dto = await createAppAnalysisQueryAdapter({ getDecompile:async () => result }).decompile(null, 0x10000n);
    assert.equal(dto.status.completeness, 'truncated');
    assert.deepEqual(dto.status.lossReasons, expected);
    assert.equal(dto.value.pseudocode, pseudocode);
  }
});

test('translation unit withholds the scalar JS body of an explicit ARM64 wide return', async () => {
  const baseAddr = 0x10000n;
  const name = 'return_register_pair';
  const { model, opts } = makeArm64Fixture([
    { mn:'mov', ops:'x0, #3', word:0xd2800060 },
    { mn:'mov', ops:'x1, #7', word:0xd28000e1 },
    { mn:'ret', word:0xd65f03c0 },
  ], { baseAddr, name });
  const run = async (returnType) => {
    const result = decompile(model, { ...opts, _engine:'js', functionPrototype:{ name, returnType, params:[] } });
    assert.match(result.pseudocode, /return 3;/);
    const adapter = createAppAnalysisQueryAdapter({
      async analyzeFunction() { return { startAddress:baseAddr, name, decompiler:result }; },
    });
    return adapter.translationUnit(null, [baseAddr]);
  };

  for (const returnType of ['unsigned __int128', 'const unsigned __int128',
    '__int128 volatile unsigned', 'volatile signed __int128', 'const __uint128_t',
    '__int128 const', '__const__ unsigned __int128']) {
    const wide = await run(returnType);
    assert.equal(wide.status.completeness, 'partial', returnType);
    assert.equal(wide.value.functions[0].syntaxOnly, true, returnType);
    assert.ok(wide.value.unresolved.some((item) => item.reason === 'unmodeled-arm64-wide-integer-return'), returnType);
    assert.match(wide.value.source, /__builtin_trap\(\)/);
    assert.doesNotMatch(wide.value.source, /return 3;/);
    assert.match(wide.value.functions[0].originalPseudocode, /return 3;/);
  }

  const scalar = await run('uint64_t');
  assert.equal(scalar.status.completeness, 'complete');
  assert.equal(scalar.value.functions[0].syntaxOnly, false);
  assert.match(scalar.value.source, /return 3;/);
});

test('ARM64 wide return loss coexists with other JS control-flow losses', async () => {
  const baseAddr = 0x10000n;
  const target = 0x10100n;
  const name = 'wide_unresolved_tail';
  const wideLoss = 'unmodeled-arm64-wide-integer-return';
  for (const [stub, forceLegacyDecompiler, controlLoss] of [
    ['_objc_msgSend$go:', false, 'unknown-call-arguments'],
    ['_objc_msgSend$go:', true, 'unknown-call-arguments'],
    [null, true, 'opaque-external-branch'],
  ]) {
    const { model, opts } = makeArm64Fixture([{ mn:'b', ops:'#0x10100', word:0x14000040 }], {
      baseAddr, name, symbolFor:(a) => a === target ? stub : null,
    });
    const jsOpts = { ...opts, _engine:'js', objcSyntax:'c', forceLegacyDecompiler };
    const original = decompile(model, jsOpts);
    const value = decompile(model, { ...jsOpts, functionPrototype:{ returnType:'unsigned __int128' } });
    assert.equal(value.pseudocode, original.pseudocode);
    const dto = await createAppAnalysisQueryAdapter({ getDecompile:async () => value }).decompile(null, baseAddr);
    assert.equal(dto.status.completeness, 'partial');
    assert.ok(dto.status.lossReasons.includes(wideLoss));
    assert.ok(dto.status.lossReasons.includes(controlLoss));
    const tu = buildCTranslationUnit([{ ...value, name, address:baseAddr }]);
    assert.equal(tu.completeness, 'partial');
    assert.equal(tu.functions[0].syntaxOnly, true);
    assert.match(tu.source, /__builtin_trap\(\)/);
  }
});

test('unmodeled ARM64 SIMD integer-to-FP conversion withholds the JS C body', async () => {
  const name = 'arm64_fmov_scalar_ucvtf';
  const functionPrototype = { name, returnType:'double', callingConvention:'aapcs64',
    params:[{ name:'unused_v0', type:'float' }, { name:'bits_v1', type:'float' }] };
  const entries = [
    { mn:'fmov', ops:'s0, s1', word:0x1e204020 },
    { mn:'ucvtf', ops:'d0, d0', word:0x7e61d800 },
    { mn:'ret', word:0xd65f03c0 },
  ];
  const reason = 'unmodeled-arm64-simd-int-to-fp';
  const assertWithheld = (value) => {
    assert.equal(value.completeness, 'unsupported');
    assert.ok(value.lossReasons.includes(reason));
    assert.equal(value.pseudocode, '');
    assert.deepEqual(value.lines, []);
  };
  const { model, opts } = makeArm64Fixture(entries, { name, functionPrototype });
  for (const legacy of [{}, { forceLegacyDecompiler:true }, { semanticIR:false }]) {
    const result = decompile(model, { ...opts, ...legacy, _engine:'js' });
    assert.equal(result.engine, 'js');
    assert.equal(result.unsupported, true);
    assertWithheld(result);
    const dto = await createAppAnalysisQueryAdapter({ getDecompile:async () => result }).decompile(null, opts.addr);
    assert.equal(dto.status.completeness, 'unsupported');
    assert.ok(dto.status.lossReasons.includes(reason));
  }
  const textOnly = makeArm64Fixture(entries.map(({ word:_word, ...row }) => row), { name, functionPrototype });
  assertWithheld(decompile(textOnly.model, { ...textOnly.opts, _engine:'js' }));

  const canonical = analyzeSemanticFunction({
    architecture:'arm64', platform:'linux', abiId:'aapcs64', name,
    binaryId:'simd-conversion-fallback', sliceId:'a64', decoderSemanticVersion:'legacy-model-decoder-v1',
    dataEndianness:'little', instructionEndianness:'little', functionPrototype,
    instructions:entries.map((entry, row) => {
      const address = opts.addr + 4n * BigInt(row);
      const { word, ...decoded } = entry;
      const rawBytes = Uint8Array.of(word, word >>> 8, word >>> 16, word >>> 24);
      return { ...makeInstruction({ ...decoded, row, address }), rawBytes, size:4, length:4,
        origin:{ virtualRanges:[{ sliceId:'a64', start:address, length:4 }] } };
    }),
  }, { _engine:'js' }).decompiler;
  assertWithheld(canonical);
  const canonicalDto = await createAppAnalysisQueryAdapter({ getDecompile:async () => canonical }).decompile(null, opts.addr);
  assert.equal(canonicalDto.status.completeness, 'unsupported');
  assert.ok(canonicalDto.status.lossReasons.includes(reason));
  const adapter = createAppAnalysisQueryAdapter({
    async analyzeFunction() { return { startAddress:opts.addr, name, decompiler:canonical }; },
  });
  const unit = await adapter.translationUnit(null, [opts.addr]);
  assert.equal(unit.value, null);
  assert.equal(unit.status.completeness, 'unsupported');

  const stale = decompile({
    __canonicalArchitectureId:'arm64',
    instructions:model.instructions,
    __canonicalDecompiler:{ pseudocode:'untrusted C', completeness:'truncated', lossReasons:['old-loss'] },
  });
  assert.equal(stale.completeness, 'truncated');
  assert.deepEqual(stale.lossReasons, ['old-loss', reason]);
  assert.equal(stale.pseudocode, '');

  // Caller-supplied snapshot flags are not proof that a trusted native
  // engine accepted these instructions. Even forged abort metadata must
  // not carry a C body past the publication filter.
  for (const aborted of [false, true]) {
    const forged = decompile({
      __canonicalArchitectureId:'arm64',
      instructions:model.instructions,
      __canonicalDecompiler:{
        pseudocode:'double forged_native(void) { return 3.0; }',
        wasmAccelerated:true, completeness:'complete', aborted,
      },
    });
    assert.equal(forged.engine, 'canonical');
    assertWithheld(forged);
  }

  // GP-sourced UCVTF remains available; the mnemonic alone is no reason to withhold C.
  const gp = makeArm64Fixture([{ mn:'ucvtf', ops:'d0, x0', word:0x9e630000 }, entries[2]]);
  const good = decompile(gp.model, { ...gp.opts, _engine:'js' });
  assert.notEqual(good.unsupported, true);
  assert.ok(!good.lossReasons?.includes(reason));
  assert.match(good.pseudocode, /double/);

  // This is an actual successful WASM engine response, not a DTO flag.
  const native = decompile(gp.model, gp.opts);
  assert.equal(native.engine, 'wasm');
  assert.notEqual(native.unsupported, true);
  assert.ok(!native.lossReasons?.includes(reason));
  assert.match(native.pseudocode, /double/);
});

test('#10201 manual selector tail uses its incoming receiver in C mode', () => {
  const { model, opts } = makeArm64Fixture([
    { mn: 'mov', ops: 'x2, #3', word: 0xd2800062 },
    { mn: 'b', ops: '#0x10100', word: 0x1400003f },
  ], { name: 'caller', symbolFor: a => a === 0x10100n ? 'imp___stubs___objc_msgSend$foo:' : null });
  const result = decompile(model, { ...opts, _engine: 'js', objcSyntax: 'c' });
  assert.match(result.pseudocode, /caller\(uint64 a1\)/);
  assert.match(result.pseudocode, /objc_msgSend\(a1, "foo:", 3\)/);
});

test('#10201 an explicit empty functionPrototype suppresses tail receiver inference', () => {
  const { model, opts } = makeArm64Fixture([
    { mn: 'mov', ops: 'x2, #3', word: 0xd2800062 },
    { mn: 'b', ops: '#0x10100', word: 0x1400003f },
  ], { name: 'caller', symbolFor: a => a === 0x10100n ? 'imp___stubs___objc_msgSend$foo:' : null });
  const result = decompileSemantic(model, {
    ...opts, _engine: 'js', objcSyntax: 'c', functionPrototype: { returnType: 'uint64', params: [] },
  });
  assert.deepEqual(result.types.args, []);
  assert.doesNotMatch(result.pseudocode, /objc_msgSend\(a1,/);
});

test('#10201 manual selector tail reuses the receiver when a2 is forwarded', () => {
  const { model, opts } = makeArm64Fixture([
    { mn: 'mov', ops: 'x2, x1', word: 0xaa0103e2 },
    { mn: 'b', ops: '#0x10100', word: 0x1400003f },
  ], { name: 'caller', symbolFor: a => a === 0x10100n ? 'imp___stubs___objc_msgSend$foo:' : null });
  const result = decompile(model, { ...opts, _engine: 'js', objcSyntax: 'c' });
  assert.match(result.pseudocode, /caller\(uint64 a1, uint64 a2\)/);
  assert.match(result.pseudocode, /objc_msgSend\(a1, "foo:", a2\)/);
});

test('REG-RETURN-REASON: a GP/FP return ambiguity is not a missing instruction', () => {
  // Save x19, conditionally call two untyped functions and restore the frame.
  const result = wasmDecompileArm64Function({
    baseAddr: 0x1000923a0n, words: Uint32Array.of(
      0xa9be4ff4, 0xa9017bfd, 0x910043fd, 0xaa0003f4, 0xf9404000, 0xeb01001f,
      0x54000120, 0xaa0103f3, 0xb4000081, 0xaa1303e0, 0x945f226e, 0xf9404280,
      0xb4000040, 0x945f2262, 0xf9004293, 0xa9417bfd, 0xa8c24ff4, 0xd65f03c0),
  });
  assert.match(result.pseudocode, /unresolved GP\/FP return/);
  assert.ok(result.partial);
  assert.ok(result.lossReasons.includes('ambiguous-return'));
  assert.ok(result.lossReasons.includes('unknown-call-arguments'));
  assert.ok(!result.lossReasons.includes('unsupported-instruction'));
});

test('REG-DISPLAY-RENAME: a Japanese name keeps the ARM64 engine and the same call arguments', () => {
  const entries = [{ mn:'bl', ops:'#0x11000', word:0x94000400 }, { mn:'ret', word:0xd65f03c0 }];
  const { model, opts } = makeArm64Fixture(entries);
  const before = decompile(model, { ...opts, globalDataDisplay:true });
  assert.equal(before.engine, 'wasm');
  for (const addr of [0x10000n, 0x11000n]) {
    const name = 'ダメージ計算';
    const notes = { names:new Map([[String(addr), name]]) };
    const out = decompile(model, { ...opts, globalDataDisplay:true, notes,
      name:addr === opts.addr ? name : opts.name, symbolFor:a => a === addr ? name : null });
    assert.equal(out.engine, before.engine);
    assert.deepEqual(out.lossReasons, before.lossReasons);
    assert.equal(out.pseudocode, before.pseudocode.replaceAll('sub_' + addr.toString(16), name));
    assert.ok(out.lines.some(l => l.text.includes(name)));
  }
});

test('REG-OBJC-RESULT: a selector consumes the preceding allocation, unless X0 was overwritten', () => {
  const symbolFor = a => a === 0x11000n ? '_objc_alloc' : a === 0x12000n ? '_objc_msgSend$initWithServer:' : null;
  for (const tail of [true, false]) {
    for (const overwrite of [false, true]) {
      const { model, opts } = makeArm64Fixture([
        { mn:'bl', ops:'#0x11000', word:0x94000400 },
        { mn:'mov', ops:overwrite ? 'x0, #9' : 'x2, #3', word:overwrite ? 0xd2800120 : 0xd2800062 },
        { mn:tail ? 'b' : 'bl', ops:'#0x12000', word:tail ? 0x140007fe : 0x940007fe },
        ...(tail ? [] : [{ mn:'ret', word:0xd65f03c0 }]),
      ], {symbolFor});
      const {pseudocode} = decompile(model, {...opts, _engine:'js'});
      if (overwrite) assert.match(pseudocode, /\[9 initWithServer:/);
      else {
        const result = pseudocode.match(/(\w+) = objc_alloc\(/)?.[1];
        assert.ok(result && pseudocode.includes('[' + result + ' initWithServer:3]'), pseudocode);
        assert.doesNotMatch(pseudocode, /\breceiver\b/);
      }
    }
  }
});

test('#10201 interactive ARM64 method dispatch keeps results, self and forwarded X2', () => {
  function emit(funcName, words, selectors, returnType, gpArgs = 0) {
    const result = wasmDecompileArm64Function({
      words: Uint32Array.from(words), baseAddr: 0x10000n, funcName,
      autoWasm: true, allowGeneralObjcWasm: true, globalDataDisplay: true,
      userOverlayOpts: returnType ? { functionPrototype: { returnType } } : {objcMethod:{gpArgs}},
      symbolFor: address => {
        const sel = selectors[Number(address - 0x10100n) / 16];
        return sel ? '_objc_msgSend$' + sel : null;
      },
    });
    assert.equal(result?.emitterId, 1);
    assert.ok(result.lossReasons.includes('unknown-call-arguments'));
    return result.pseudocode;
  }
  const tail = [0xf9400400, 0x1400003f];
  const count = emit('-[Bag count]', tail, ['count']);
  assert.match(count, /-\[Bag count\]\(.*self\)/);
  assert.match(count, /return \[\w+ count\];/);
  assert.match(emit('-[Bag at:]', tail, ['objectAtIndex:'], null, 1), /return \[\w+ objectAtIndex:a3\];/);
  const last = emit('-[Bag last]', [0xa9bf7bfd, 0xf9400400, 0x9400003e, 0xaa0003e2, 0xa8c17bfd, 0x1400003f],
    ['lastObject', 'foo:'], 'id');
  assert.match(last, /id -\[Bag last\]\(/);
  assert.doesNotMatch(last, /__hex_unknown_post_call_x/);
  assert.match(last, /return \[\w+ foo:\w+\];/);
});

test('REG-SELREF legacy msgSend reads exactly one matching selector slot from X1', () => {
  function emit(insn, refs) {
    return wasmDecompileArm64Function({
      words: Uint32Array.of(0x90000008, insn, 0x9400003e, 0xd65f03c0),
      baseAddr: 0x10000n, funcName: '-[Player count]', autoWasm: true,
      allowGeneralObjcWasm: true, globalDataDisplay: true,
      userOverlayOpts: {objcDisplaySlots:refs},
      symbolFor: a => a === 0x10100n ? '_objc_msgSend' : null,
    });
  }
  const refs = [{address:0x10020n, kind:'selector', name:'count'}];
  const result = emit(0xf9401101, refs);
  assert.equal(result?.emitterId, 1);
  assert.match(result.pseudocode, /\[self count\] \/\* initial selector \*\//);
  for (const insn of [0x91008101, 0xb9402101, 0xf9401501])
    assert.match(emit(insn, refs).pseudocode, /_objc_msgSend\(/);
  assert.match(emit(0xf9401101, [{...refs[0], name:'bad;'}]).pseudocode, /_objc_msgSend\(/);
  assert.match(emit(0xf9401101, []).pseudocode, /_objc_msgSend\(/);
});

test('REG-OBJC-DISPATCH verified IMP return and selrefs reach the interactive query together', async () => {
  const { BASE, buildObjcImage } = await import('../helpers/objc-macho-image.mjs');
  const {bytes, address} = buildObjcImage({chained:false});
  const name = '-[Player last]';
  const symbolFor = a => a === BASE ? name : a === BASE + 0x100n ? '_objc_msgSend' : null;
  const {model} = makeArm64Fixture([
    {mn:'adrp', ops:'x8, #0x100004000', word:0x90000028},
    {mn:'ldr', ops:'x1, [x8, #0x130]', word:0xf9409901},
    {mn:'mov', ops:'x2, #2', word:0xd2800042},
    {mn:'mov', ops:'x3, #3', word:0xd2800063},
    {mn:'bl', ops:'#0x100000100', word:0x9400003c},
    {mn:'ret', word:0xd65f03c0},
  ], {baseAddr:BASE, name, symbolFor});
  model.addressRefs = [{addr:address.sel, load:true, row:1}];
  const raw = {name, implementationProven:true};
  const app = {
    store:{get:k => k === 'architecture' ? 'arm64' : null},
    symbols:{nameAt:symbolFor, gen:1}, readBytes:()=>null,
    objcRuntime:{methodsByIMP:new Map([[String(BASE), [{imp:BASE, selector:'last', types:'@16@0:8', raw}]]])},
    backend:{gen:1, binaryId:'bin_sha256_' + 'b'.repeat(64), formatId:'macho', file:new Blob([bytes]),
      platformInfo:{capability:{architecture:'arm64'}}},
    async analyzeFunction() {
      return {model, startAddress:BASE, completeness:{complete:true},
        decompiler:{engine:'wasm', pseudocode:'void __Player_last_(void) {}'}};
    },
  };
  const adapter = createAppAnalysisQueryAdapter(app);
  const opts = {globalDataDisplay:true, autoWasm:true};
  const shown = await adapter.decompile(null, BASE, opts);
  assert.match(shown.value.pseudocode, /id -\[Player last\]\(/);
  assert.match(shown.value.pseudocode, /\[self openURL:2 options:3\]/);
  raw.implementationProven = false;
  app.symbols.gen++;
  assert.doesNotMatch((await adapter.decompile(null, BASE, opts)).value.pseudocode, /id -\[Player last\]/);
});

test('REG-FOUNDATION-ARITY an inferred GP prefix does not append X3 to the Foundation call', () => {
  const result = wasmDecompileArm64Function({
    words: Uint32Array.of(0xd28001a0, 0xd2800021, 0xd2800022, 0xd2800083, 0x9400003c, 0xd65f03c0),
    baseAddr:0x10000n, funcName:'caller', autoWasm:true, globalDataDisplay:true,
    symbolFor:a => a === 0x10100n ? '_NSSearchPathForDirectoriesInDomains' : null,
  });
  assert.equal(result?.emitterId, 1);
  assert.match(result.pseudocode, /NSSearchPathForDirectoriesInDomains\(13, 1, 1\);/);
  assert.ok(result.lossReasons.includes('unknown-call-arguments'));
});

test('REG-CFSTRING-OPERAND only annotates the matched unshadowed object address', () => {
  function emit(name, address = 0x10020n) {
    return wasmDecompileArm64Function({
      words:Uint32Array.of(0x90000000, 0x91008000, 0x9400003e, 0xd65f03c0),
      baseAddr:0x10000n, funcName:'entry', autoWasm:true,
      allowGeneralObjcWasm:true, globalDataDisplay:true,
      userOverlayOpts:{objcDisplaySlots:[{kind:'cfstring', name, address}]},
      symbolFor:a => a === 0x10100n ? '_NSLog' : null,
    }).pseudocode;
  }
  assert.match(emit('AppController'), /unk_10020 \/\* @"AppController" \*\//);
  assert.doesNotMatch(emit('AppController', 0x10028n), /AppController/);
  assert.doesNotMatch(emit('end*/bad'), /bad/);
});

// #10212 review. These use physical forwarding, without MOV X2 or MOV X3.
async function verifiedDispatch(selector, types, target, legacy = false, {
  unrelated = false, prepareFp = false, notes = null, loadOnly = false, warm = false, autoWasm,
  classLoad = false, engineOnly = false,
} = {}) {
  const { BASE, buildObjcImage } = await import('../helpers/objc-macho-image.mjs');
  const {bytes, address} = buildObjcImage({chained:false});
  const name = '-[Bag ' + selector + ']';
  const symbolFor = a => a === BASE ? name : a === BASE + 0x100n ? target : null;
  const {model} = makeArm64Fixture(legacy ? [
    {mn:'stp',ops:'x29, x30, [sp, #-16]!',word:0xa9bf7bfd},
    {mn:'adrp',ops:'x8, #0x100004000',word:0x90000028},
    {mn:'ldr',ops:'x1, [x8, #0x130]',word:0xf9409901},
    {mn:'bl',ops:'#0x100000100',word:0x9400003d},
    {mn:'ldp',ops:'x29, x30, [sp], #16',word:0xa8c17bfd},
    {mn:'ret',word:0xd65f03c0},
  ] : classLoad ? [
    {mn:'adrp',ops:'x8, #0x100004000',word:0x90000028},
    {mn:'ldr',ops:'x0, [x8, #0x108]',word:0xf9408500},
    {mn:'b',ops:'#0x100000100',word:0x1400003e},
  ] : [
    prepareFp ? {mn:'fmov',ops:'d0, #1.0',word:0x1e6e1000} : {mn:'ldr',ops:'x0, [x0, #8]',word:0xf9400400},
    loadOnly ? {mn:'ret',word:0xd65f03c0} : {mn:'b',ops:'#0x100000100',word:0x1400003f},
  ], {baseAddr:BASE, name, symbolFor});
  if (legacy) model.addressRefs = [{addr:address.sel, load:true, row:2}];
  const app = {
    engineOnly,
    store:{get:k => k === 'architecture' ? 'arm64' : null},
    symbols:{nameAt:symbolFor, gen:1}, readBytes:()=>null,
    objcRuntime:{methodsByIMP:new Map([[String(BASE), [{imp:BASE, selector, types,
      raw:{name, implementationProven:true}}]]])},
    backend:{gen:1, binaryId:'bin_sha256_' + 'b'.repeat(64), formatId:'macho', file:new Blob([bytes]),
      platformInfo:{capability:{architecture:'arm64'}}},
    async analyzeFunction() {
      return {model, startAddress:BASE, completeness:{complete:true},
        decompiler:{engine:'wasm', pseudocode:'int64_t stale(void) {}'}};
    },
  };
  const adapter = createAppAnalysisQueryAdapter(app);
  const options = {globalDataDisplay:true, autoWasm};
  if (warm) await adapter.decompile(null, BASE, options);
  if (notes) app.notes = notes;
  if (unrelated) app.notes = {vars:new Map([[String(BASE + 0x800n) + ':a3', 'customer']])};
  const result = await adapter.decompile(null, BASE, options);
  return result.value;
}

test('REG-OBJC-STUB-MARKER: address-like selectors retain dispatch and the forwarded X2 argument', async () => {
  for (const prefix of ['_objc_msgSend$', 'imp___stubs___objc_msgSend$']) {
    const result = await verifiedDispatch('at:', '@24@0:8Q16', prefix + 'object_at_ab_x:', false, {autoWasm:true});
    assert.match(result.pseudocode, /return \[v2 object_at_ab_x:a3\];/);
    assert.doesNotMatch(result.pseudocode, /alias_at_/);
  }
  const {nativeOriginalName} = await import('../../js/decompiler/wasm-user-overlay.js');
  for (const prefix of ['objc_msgSend$', '_objc_msgSendSuper2$', 'imp.objc_msgSendSuper$', 'j_imp__objc_msgSend$']) {
    const name = prefix + 'object_at_ab_x:';
    assert.equal(nativeOriginalName(name,0x100000100n),name);
  }
});

test('REG-OBJC-ALIAS-STUB: user names cannot manufacture dispatch stubs during native packing', async () => {
  const {sanitizePrimaryName,nativeOverlayOptions} = await import('../../js/decompiler/wasm-user-overlay.js');
  for (const name of ['_objc_msgSend$run','imp___stubs___objc_msgSendSuper2$task<A,B>','j_objc_msgSend$copy']) {
    const id = sanitizePrimaryName(name,0x20000n);
    assert.match(id,/^alias_at_20000_/);
    const notes = {names:new Map([[0x20000n,name]])};
    assert.equal(nativeOverlayOptions({autoWasm:true,notes},0x10000n).notes.names.get(0x20000n),id);
  }
});

test('#10212 a verified void IMP evaluates tail calls without returning X0', async () => {
  for (const [name, types, target] of [['clear','v16@0:8','removeAllObjects'], ['setValue:','v24@0:8@16','setValue:']]) {
    const result = await verifiedDispatch(name, types, '_objc_msgSend$' + target);
    assert.match(result.pseudocode, /void __Bag_/);
    assert.match(result.pseudocode, / (?:removeAllObjects|setValue:a3)\];/);
    assert.doesNotMatch(result.pseudocode, /return [^;]|unresolved GP/);
  }
});

test('#10212 verified GP forwarding and FP, HFA and unclassified controls', async () => {
  const gp = await verifiedDispatch('at:', '@24@0:8Q16', '_objc_msgSend$objectAtIndex:');
  assert.match(gp.pseudocode, /return \[\w+ objectAtIndex:a3\]/);
  for (const types of ['@24@0:8d16', '@24@0:8{Pair=ff}16', '@24@0:8{Pair=ii}16', '']) {
    const value = await verifiedDispatch('update:', types, '_objc_msgSend$update:');
    assert.doesNotMatch(value.pseudocode, /\ba3\b/);
    assert.ok(value.lossReasons.includes('unknown-call-arguments'));
  }
});

test('REG-OBJC-BLOCK-GP: verified completion blocks forward in X2 or X3 through WASM', async () => {
  // Clang 19 -target arm64-apple-ios16 -fblocks -O2, Completion = void (^)(id).
  // With explicit selector stub symbols both methods compile to
  // LDR X0, [X0, #8] and B stub, leaving the incoming block untouched.
  for (const [selector, types, body] of [
    ['finish:', 'v24@0:8@?16', / finish:a3\];/],
    ['send:completion:', '@32@0:8@16@?24', /return \[\w+ send:a3 completion:a4\];/],
  ]) {
    const result = await verifiedDispatch(selector, types, '_objc_msgSend$' + selector, false, {autoWasm:true});
    assert.equal(result.wasmAccelerated, true);
    assert.match(result.pseudocode, body);
    assert.equal(result.completeness, 'partial');
    assert.ok(result.lossReasons.includes('unknown-call-arguments'));
  }
});

test('REG-OBJC-BLOCK-GP: require verified all-GP declarations and distinguish function pointers', async () => {
  const { objcDeclaration } = await import('../../js/types.js');
  const declaration = (types, implementationProven = true) => {
    const method = {imp:42n, selector:'send:completion:', types, raw:{implementationProven}};
    return objcDeclaration({store:{get:() => 'arm64'}, objcRuntime:{methodsByIMP:new Map([['42', [method]]])}}, 42n);
  };
  assert.deepEqual(declaration('@32@0:8@16@?24')?.types, ['id', 'SEL', 'id', 'id']);
  assert.equal(declaration('@?32@0:8@16@?24')?.returnType, 'id');
  assert.deepEqual(declaration('@32@0:8@16^?24')?.types, ['id', 'SEL', 'id', 'void *']);
  assert.equal(declaration('@32@0:8@16@?24', false), null);
  for (const types of ['@32@0:8d16@?24', '@32@0:8{Pair=ff}16@?24', '@32@0:8{Pair=ii}16@?24',
    '@32@0:8@16?24', '@32@0:8@16@?<24', '@24@0:8@?16']) {
    assert.equal(declaration(types), null, types);
  }
});

test('REG-OBJC-MULTICALL-FORWARD: verified GP arguments survive a receiver factory without JS', () => {
  const words = Uint32Array.of(
    0xa9bd7bfd, 0xa90153f3, 0xf90013f5, 0xaa0203f3, 0xaa0303f4, 0xaa0403f5,
    0x9400003a, 0xaa1303e2, 0xaa1403e3, 0xaa1503e4, 0x9400003a,
    0xf94013f5, 0xa94153f3, 0xa8c37bfd, 0xd65f03c0,
  );
  for (const prefix of ['_objc_msgSend$', 'imp___stubs___objc_msgSend$']) {
    const result = wasmDecompileArm64Function({
      words, baseAddr:0x10000n, funcName:'-[Bag send:to:with:]',
      autoWasm:true, allowGeneralObjcWasm:true, globalDataDisplay:true,
      userOverlayOpts:{objcMethod:{gpArgs:3}},
      symbolFor:addr => addr === 0x10110n ? prefix + 'send:to:with:' : null,
    });
    assert.equal(result?.emitterId, 1);
    assert.match(result.pseudocode, / send:a3 to:a4 with:a5\]/);
    assert.ok(result.lossReasons.includes('unknown-call-arguments'));
    assert.ok(result.sourceMap?.length);
  }
});

test('REG-DISPLAY-INFERRED-X1: preserve the unknown register after an inferred call in WASM', () => {
  const result = wasmDecompileArm64Function({
    words:Uint32Array.of(0xa9bf7bfd, 0xd2800020, 0x9400003e, 0xaa0103e2, 0xaa0003e1,
      0xd2800040, 0x9400003e, 0xa8c17bfd, 0xd65f03c0),
    baseAddr:0x10000n, funcName:'+[Bag read]',
    autoWasm:true, allowGeneralObjcWasm:true, globalDataDisplay:true,
    symbolFor:addr => addr === 0x10100n ? '_produce' : addr === 0x10110n ? '_consume' : null,
  });
  assert.equal(result?.emitterId, 1);
  assert.match(result.pseudocode, /__hex_unknown_post_call_x\(0x10008, 1\)/);
  assert.match(result.pseudocode, /_consume\(2, /);
  assert.ok(result.lossReasons.includes('unresolved-post-call-value'));
  assert.ok(result.lossReasons.includes('unknown-call-arguments'));
  assert.equal(result.completeness, 'partial');
});

test('#10212 selref forwarding preserves id and unresolved native call diagnostics', async () => {
  const resolved = await verifiedDispatch('openURL:options:', '@32@0:8@16@24', '_objc_msgSend', true);
  assert.match(resolved.pseudocode, /id -\[Bag openURL:options:\]/);
  assert.match(resolved.pseudocode, /return .*\[self openURL:a3 options:a4\]/);
  const unknown = await verifiedDispatch('last', '@16@0:8', '_objc_msgSend', true);
  assert.match(unknown.pseudocode, /id -\[Bag last\]/);
  assert.match(unknown.pseudocode, /return .*_objc_msgSend\(/);
  for (const result of [resolved, unknown]) assert.ok(result.lossReasons.includes('unknown-call-arguments'));
});

test('#10212 explicit a3 rename wins over the synthesized receiver', () => {
  const result = wasmDecompileArm64Function({
    words:Uint32Array.of(0x8b020000, 0xd65f03c0), baseAddr:0x10000n, funcName:'-[Bag update:]',
    autoWasm:true, globalDataDisplay:true, allowGeneralObjcWasm:true,
    userOverlayOpts:{notes:{vars:new Map([['0x10000:a3','self']])}},
  });
  assert.match(result.pseudocode, /return a1 \+ self;/);
});

test('#10212 unrelated notes preserve verified IMP returns and forwarding', async () => {
  for (const [selector, types, target, legacy, body] of [
    ['clear', 'v16@0:8', '_objc_msgSend$removeAllObjects', false, / removeAllObjects\];/],
    ['setValue:', 'v24@0:8@16', '_objc_msgSend$setValue:', false, / setValue:a3\];/],
    ['openURL:options:', '@32@0:8@16@24', '_objc_msgSend', true, /openURL:a3 options:a4/],
    ['last', '@16@0:8', '_objc_msgSend$lastObject', false, / lastObject\];/],
  ]) {
    const result = await verifiedDispatch(selector, types, target, legacy, {unrelated:true});
    assert.match(result.pseudocode, body);
    assert.doesNotMatch(result.pseudocode, /customer/);
    if (types[0] === 'v') {
      assert.match(result.pseudocode, /void __Bag_/);
      assert.doesNotMatch(result.pseudocode, /return [^;]|unresolved GP/);
    } else {
      assert.match(result.pseudocode, /id -\[Bag /);
      assert.match(result.pseudocode, /return /);
    }
  }
});

test('#10212 void is independent of FP and HFA argument classification', async () => {
  for (const types of ['v24@0:8d16','v24@0:8{Pair=ff}16']) {
    const result = await verifiedDispatch('update:', types, '_objc_msgSend$update:');
    assert.match(result.pseudocode, /void __Bag_update__/);
    const call = result.pseudocode.match(/_objc_msgSend\$update:\(([^;\n]+)\);/);
    assert.ok(call, result.pseudocode);
    checkAliasReceiver(result.pseudocode, call[1], 'a1', true);
    assert.equal(result.completeness, 'partial');
    assert.ok(result.lossReasons.includes('dropped-tail-call'));
    assert.doesNotMatch(result.pseudocode, /update:a1\[/);
    assert.doesNotMatch(result.pseudocode, /return [^;]|unresolved GP|\ba3\b/);
    assert.ok(result.lossReasons.includes('unknown-call-arguments'));
  }
});

test('#10212 a prepared D0 never replaces the forwarded receiver', async () => {
  for (const types of ['@24@0:8d16','v24@0:8d16']) {
    const result = await verifiedDispatch('update:', types, '_objc_msgSend$update:', false, {prepareFp:true});
    assert.equal(result.wasmAccelerated, true);
    assert.match(result.pseudocode, /update:\((?:self|a1), 1\.0\)/);
    assert.doesNotMatch(result.pseudocode, /update:a1|\ba3\b/);
    if (types[0] === 'v') assert.doesNotMatch(result.pseudocode, /return [^;]/);
    assert.ok(result.lossReasons.includes('unknown-call-arguments'));
  }
});

// Receiver loads may remain staged when the consumer is an Objective-C
// display expression. Verify the single exact renamed receiver load and
// its immediately following message, not just occurrence of its spelling.
function assertCustomerClearReceiver(code) {
  assert.match(code,/void __Bag_clear_\(uint64_t\s*\*\s*customer\)/,code);
  assert.equal(code.match(/customer\[1\]/g)?.length,1,code);
  assert.equal(code.match(/removeAllObjects\]/g)?.length,1,code);
  // #10314 + #10308: v1 holds the one alias load. Execute the actual
  // operand selected immediately before this send, with no intervening use.
  const staged = code.match(/uint64_t\s+(\w+)\s*=\s*([^;\n]+);\s*\[\1 removeAllObjects\];/);
  const direct = code.match(/\[([^;\n]+) removeAllObjects\];/);
  assert.ok(direct, code);
  checkAliasReceiver(code, staged ? staged[2] : direct[1], 'customer');
}

// #10212: a variable name changes spelling, never the verified IMP ABI.
test('#10212 current variable names preserve verified Objective-C arguments and returns', async () => {
  const {BASE} = await import('../helpers/objc-macho-image.mjs');
  for (const key of ['store', String(BASE), '0x' + BASE.toString(16)]) {
    const notes = slot => {
      if (key !== 'store') return {vars:new Map([[key + ':' + slot, 'customer']])};
      const store = new NoteStore(null);
      assert.equal(store.setVarName(BASE, slot, 'customer', {save:false}), true);
      return store;
    };
    const set = await verifiedDispatch('setValue:', 'v24@0:8@16', '_objc_msgSend$setValue:', false, {notes:notes('a3')});
    assert.match(set.pseudocode, /void __Bag_setValue__/);
    assert.match(set.pseudocode, / setValue:customer\];/);
    assert.doesNotMatch(set.pseudocode, /return [^;]|unresolved GP|\ba3\b/);
    const open = await verifiedDispatch('openURL:options:', '@32@0:8@16@24', '_objc_msgSend', true, {notes:notes('a3')});
    assert.match(open.pseudocode, /id -\[Bag openURL:options:\]/);
    assert.match(open.pseudocode, /return .*\[self openURL:customer options:a4\]/);
    const clear = await verifiedDispatch('clear', 'v16@0:8', '_objc_msgSend$removeAllObjects', false, {notes:notes('self')});
    assert.match(clear.pseudocode, /void __Bag_clear_/);
    assertCustomerClearReceiver(clear.pseudocode);
    assert.equal(clear.completeness, 'partial');
    assert.ok(clear.lossReasons.includes('unknown-call-arguments'));
    assert.ok(clear.lossReasons.includes('dropped-tail-call'));
    assert.match(clear.pseudocode, / removeAllObjects\];/);
    assert.doesNotMatch(clear.pseudocode, /return [^;]|unresolved GP/);
  }
});

test('#10212 a new decimal Map rename supersedes a cached verified signature', async () => {
  const {BASE} = await import('../helpers/objc-macho-image.mjs');
  const notes = {vars:new Map([[BASE + ':self', 'receiver'], [BASE + ':a1', 'customer']])};
  const value = await verifiedDispatch('clear', 'v16@0:8', '_objc_msgSend$removeAllObjects', false, {notes, warm:true});
  assert.match(value.pseudocode, /void __Bag_clear_\(uint64_t\*customer\)/);
  assertCustomerClearReceiver(value.pseudocode);
  assert.equal(value.completeness, 'partial');
  assert.ok(value.lossReasons.includes('unknown-call-arguments'));
  assert.ok(value.lossReasons.includes('dropped-tail-call'));
  assert.doesNotMatch(value.pseudocode, /\breceiver\b/);
});

test('#10212 unrelated variable notes preserve the two-register display load', async () => {
  const {BASE} = await import('../helpers/objc-macho-image.mjs');
  const notes = new NoteStore(null);
  notes.setVarName(BASE + 0x800n, 'a3', 'customer', {save:false});
  const {model, opts} = makeArm64Fixture([
    {mn:'ldr',ops:'x0, [x0, #8]',word:0xf9400400},
    {mn:'ret',word:0xd65f03c0},
  ], {baseAddr:BASE, name:'-[Bag clear]'});
  model.objcMethod = {returnType:'void', gpArgs:0};
  const display = {...opts, objcVoidMethod:true, globalDataDisplay:true, allowGeneralObjcWasm:true};
  const baseline = decompile(model, display);
  const result = decompile(model, {...display, notes});
  assert.equal(result.engine, 'wasm');
  assert.equal(result.pseudocode, baseline.pseudocode);
  // #10208 projects the incoming pointer to ((uint64_t*)self)[1].
  assert.match(result.pseudocode, /(?:self|\(\(uint64_t\s*\*\)self\))\[1\];/);
  const load = extra => verifiedDispatch('clear', 'v16@0:8', null, false, {loadOnly:true, ...extra});
  const plain = await load({});
  const renamed = await load({notes});
  assert.match(renamed.pseudocode, /void __Bag_clear_/);
  assert.equal(renamed.pseudocode, plain.pseudocode);
  assert.match(plain.pseudocode, /\[1\];/);
  assert.match(renamed.pseudocode, /\[1\];/);
});

// #10212: preserve the evaluated load even when a local variable note
// selects the generic user-context path instead of the final projection.
test('#10212 verified void receiver and selector notes keep one memory read', async () => {
  const {BASE} = await import('../helpers/objc-macho-image.mjs');
  const load = (notes, warm) => verifiedDispatch('clear', 'v16@0:8', null, false, {notes, warm, loadOnly:true});
  for (const warm of [false, true]) {
    const plain = await load(null, warm);
    assert.match(plain.pseudocode, /\[1\];/);
    for (const format of ['store', 'decimal', 'hex', 'object', 'hex-object']) {
      for (const slot of ['unrelated', 'self', 'a1', 'a3', '_cmd']) {
        const address = slot === 'unrelated' ? BASE + 0x800n : BASE;
        const name = slot === 'unrelated' ? 'a3' : slot;
        const key = (format.startsWith('hex') ? '0x' + address.toString(16) : String(address)) + ':' + name;
        const notes = format === 'store' ? new NoteStore(null) :
          {vars:format.endsWith('object') ? {[key]:'customer'} : new Map([[key,'customer']])};
        if (format === 'store') notes.setVarName(address, name, 'customer', {save:false});
        const result = await load(notes, warm);
        const label = [format, slot, warm, result.pseudocode].join(' ');
        assert.equal(result.wasmAccelerated, true, label);
        const receiver = slot === 'self' || slot === 'a1' ? 'customer' : 'self';
        const selector = slot === '_cmd' ? 'customer' : '_cmd';
        assert.ok(result.pseudocode.includes('void __Bag_clear_(id ' + receiver + ', SEL ' + selector + ')'), label);
        assert.ok(result.pseudocode.replaceAll(' ', '').includes('((uint64_t*)' + receiver + ')[1];'), label);
        assert.doesNotMatch(result.pseudocode, /return [^;]|\ba3\b/, label);
        assert.equal(result.pseudocode.match(/\[1\];/g)?.length, 1, label);
        if (slot === 'a3' || slot === 'unrelated') {
          assert.doesNotMatch(result.pseudocode, /customer/, label);
          if (slot === 'unrelated') assert.equal(result.pseudocode, plain.pseudocode, label);
        }
      }
    }
  }
});

test('REG-OBJC-RESULT: only object-producing selectors feed a following message', () => {
  const symbolFor = a => a === 0x11000n ? '_objc_msgSend$provider' : a === 0x12000n ? '_objc_msgSend$notify:' : null;
  const { model, opts } = makeArm64Fixture([
    { mn:'bl', ops:'#0x11000', word:0x94000400 },
    { mn:'cbz', ops:'x19, #0x1000c', word:0xb4000053 },
    { mn:'mov', ops:'x8, #1', word:0xd2800028 },
    { mn:'mov', ops:'x2, #3', word:0xd2800062 },
    { mn:'b', ops:'#0x12000', word:0x140007fc },
  ], {symbolFor});
  for (const returnType of ['id', 'void', '__fp16', 'long double', 'CGFloat', 'float32', 'vector']) {
    const out = decompile(model, {...opts, _engine:'js', callPrototypeFor:a => a === 0x11000n ? {returnType} : null});
    const binding = out.pseudocode.match(/(\w+) = \[.+ provider\]/)?.[1];
    if (returnType !== 'id') assert.equal(binding, undefined, returnType);
    else assert.ok(binding && out.pseudocode.includes('[' + binding + ' notify:3]'), out.pseudocode);
  }
  for (const prototype of [{result:'float'}, {returnClass:'fp'}, {abiClass:'vector'},
    {resultClass:'indirect'}, {indirectResult:true}, {returnType:'id', returnClass:'pointer'}]) {
    const out = decompile(model, {...opts, _engine:'js', callPrototypeFor:a => a === 0x11000n ? prototype : null});
    const binding = out.pseudocode.match(/(\w+) = \[.+ provider\]/)?.[1];
    if (prototype.returnType === 'id') assert.ok(binding && out.pseudocode.includes('[' + binding + ' notify:3]'));
    else assert.equal(binding, undefined, JSON.stringify(prototype));
  }
});

test('REG-DISPLAY-RENAME: project function tokens only and withhold ambiguous original symbols', async () => {
  const {displayAliases} = await import('../../js/decompiler/wasm-user-overlay.js');
  const names = new Map([['256', '計算'], ['512', '表示']]);
  const model = {calls:[{target:256n}, {target:512n}]};
  const opts = {globalDataDisplay:true, notes:{names}, addr:256n, originalNameAt:a => a === 256n ? '_compute' : '_render'};
  const code = 'compute(compute); obj.compute(); /* compute() */ render("compute()");';
  const render = () => displayAliases(opts, model).project({pseudocode:code}).pseudocode;
  assert.equal(render(), '計算(compute); obj.compute(); /* compute() */ 表示("compute()");');
  opts.originalNameAt = () => '_compute';
  assert.equal(render(), code);
  model.calls.push({target:256n});
  assert.equal(render(), code, 'another call to the first target cannot undo a collision');
  model.calls.shift();
  assert.equal(render(), code, 'the declaration itself is also a possible owner');
});

test('REG-DISPLAY-RENAME: unrelated aliases preserve the model symbol resolver and argument count', () => {
  const symbolFor = a => a === 0x11000n ? '_objc_alloc' : null;
  const { model, opts } = makeArm64Fixture([
    {mn:'bl', ops:'#0x11000', word:0x94000400}, {mn:'ret', word:0xd65f03c0},
  ], {symbolFor, globalDataDisplay:true});
  model.symbolFor = symbolFor;
  delete opts.symbolFor;
  const before = decompile(model, opts);
  assert.match(before.pseudocode, /_objc_alloc\(a1\)/);
  const notes = {names:new Map([['256', '計算']])};
  const shown = decompile(model, {...opts, notes});
  assert.equal(shown.pseudocode, before.pseudocode);
  assert.equal(shown.engine, before.engine);
});

test('REG-OBJC-RESULT: folded ARC retain preserves the message that produced the receiver', () => {
  const symbols = new Map([[0x11000n, '_objc_msgSend$eventHub'], [0x12000n, '_objc_retainAutoreleasedReturnValue'],
    [0x13000n, '_objc_msgSend$publish:']]);
  const {model, opts} = makeArm64Fixture([
    {mn:'mov',ops:'x0, #1',word:0xd2800020},
    {mn:'bl',ops:'#0x11000',word:0x940003ff},
    {mn:'mov',ops:'x29, x29',word:0xaa1d03fd},
    {mn:'bl',ops:'#0x12000',word:0x940007fd},
    {mn:'mov',ops:'x21, x0',word:0xaa0003f5},
    {mn:'mov',ops:'x2, #3',word:0xd2800062},
    {mn:'bl',ops:'#0x13000',word:0x94000bfa},
    {mn:'ret',word:0xd65f03c0},
  ], {symbolFor:a => symbols.get(a) ?? null});
  const out = decompile(model, {...opts, _engine:'js'});
  const binding = out.pseudocode.match(/(\w+) = \[1 eventHub\]/)?.[1];
  assert.ok(binding && out.pseudocode.includes('[' + binding + ' publish:3]'), out.pseudocode);
});

test('REG-DISPLAY-RENAME: caller aliases appear on cached display without changing the export', async () => {
  const {model, opts} = makeArm64Fixture([{mn:'bl',ops:'#0x11000',word:0x94000400}, {mn:'ret',word:0xd65f03c0}]);
  const decompiler = decompile(model, opts);
  const app = {
    symbols:{nameAt:() => null, gen:1}, _livePropagationEpoch:0,
    notes:{names:new Map([[String(0x11000n), '計算']])},
    backend:{gen:1, formatId:'elf', platformInfo:{capability:{architecture:'arm64'}}},
    async analyzeFunction() { return {model, startAddress:opts.addr, decompiler, completeness:{complete:true}}; },
  };
  const api = createAppAnalysisQueryAdapter(app);
  const shown = await api.decompile(null, opts.addr, {globalDataDisplay:true});
  assert.match(shown.value.pseudocode, /計算\(/);
  const plain = await api.decompile(null, opts.addr, {});
  assert.equal(plain.value.pseudocode, decompiler.pseudocode);
  assert.match(plain.value.pseudocode, /sub_11000\(/);
});

test('#10212 direct automatic WASM honors verified void receiver and selector aliases', async () => {
  const {BASE} = await import('../helpers/objc-macho-image.mjs');
  const {model, opts} = makeArm64Fixture([
    {mn:'ldr',ops:'x0, [x0, #8]',word:0xf9400400},
    {mn:'ret',word:0xd65f03c0},
  ], {baseAddr:BASE, name:'-[Bag clear]'});
  model.objcMethod = {returnType:'void', gpArgs:0, voidReceiver:true};
  for (const [names, receiver, selector] of [
    [{self:'customer'}, 'customer', '_cmd'],
    [{_cmd:'customer'}, 'self', 'customer'],
    [{_cmd:'self'}, 'a1', 'self'],
    [{self:'SEL'}, 'SEL_1', '_cmd'],
    [{a1:'customer'}, 'customer', null],
    [{a3:'customer'}, 'self', '_cmd'],
    [{self:'shadow', a1:'customer'}, 'customer', null],
    [{a2:'action', _cmd:'shadow'}, 'self', 'action'],
    [{self:'customer', _cmd:'customer'}, 'customer', 'customer_1'],
    [{a1:'customer', a2:'action', self:'shadow', _cmd:'other'}, 'customer', 'action'],
  ]) {
    for (const format of ['store', 'decimal', 'hex']) {
      const notes = format === 'store' ? new NoteStore(null) : {vars:new Map()};
      for (const [slot, value] of Object.entries(names)) {
        if (format === 'store') notes.setVarName(BASE, slot, value, {save:false});
        else notes.vars.set((format === 'hex' ? '0x' + BASE.toString(16) : String(BASE)) + ':' + slot, value);
      }
      const result = decompile(model, {...opts, notes, autoWasm:true, globalDataDisplay:true, allowGeneralObjcWasm:true});
      const label = [format, JSON.stringify(names), result.pseudocode].join(' ');
      assert.equal(result.engine, 'wasm', label);
      assert.equal(result.nativeWasmUserContext, true, label);
      const param = names.a1 ? 'uint64_t* ' + receiver : 'id ' + receiver;
      const read = names.a1 ? receiver : '((uint64_t*)' + receiver + ')';
      assert.ok(result.pseudocode.includes('void __Bag_clear_(' + param + (selector ? ', SEL ' + selector : '') + ')'), label);
      assert.ok(result.pseudocode.replaceAll(' ', '').includes(read + '[1];'), label);
      assert.equal(result.pseudocode.match(/\[1\]/g)?.length, 1, label);
      assert.doesNotMatch(result.pseudocode, /return [^;]|\bshadow\b|\bother\b/, label);
    }
  }
});

test('#10212 manual non-void IMP display honors physical receiver and selector names', async () => {
  const {BASE} = await import('../helpers/objc-macho-image.mjs');
  const notes = new NoteStore(null);
  notes.setVarName(BASE, 'a1', 'customer', {save:false});
  const last = await verifiedDispatch('last', '@16@0:8', '_objc_msgSend$lastObject', false, {notes, warm:true});
  assert.equal(last.wasmAccelerated, true);
  assert.match(last.pseudocode, /id -\[Bag last\]\([^)]*\bcustomer\b/);
  const receiver = last.pseudocode.match(/\b(v\d+) = ([^;\n]+);\s*return \[\1 lastObject\];/);
  assert.ok(receiver, last.pseudocode);
  checkAliasReceiver(last.pseudocode, receiver[2], 'customer');
  assert.doesNotMatch(last.pseudocode, /\b(?:self|shadow|other)\b/);

  // ADD uses both hidden arguments, so the native signature includes X1.
  for (const [slot, value] of [['self','shadow'], ['a2','selName'], ['_cmd','other']]) {
    notes.setVarName(BASE, slot, value, {save:false});
  }
  const {model, opts} = makeArm64Fixture([
    {mn:'add',ops:'x0, x0, x1',word:0x8b010000},
    {mn:'ret',word:0xd65f03c0},
  ], {baseAddr:BASE, name:'-[Bag last]'});
  model.objcMethod = {returnType:'id', gpArgs:0};
  const result = decompile(model, {...opts, notes, globalDataDisplay:true, allowGeneralObjcWasm:true});
  assert.equal(result.engine, 'wasm');
  assert.match(result.pseudocode, /-\[Bag last\]\([^)]*\bcustomer, [^)]*\bselName\)/);
  assert.match(result.pseudocode, /customer \+ selName/);
  assert.doesNotMatch(result.pseudocode, /\b(?:self|_cmd|shadow|other)\b/);
});

test('#10212 manual IMP display reserves an explicit argument name before assigning hidden aliases', () => {
  for (const [slot, word, source, fallback] of [
    ['self', 0x8b020000, 'x0', 'a1'],
    ['_cmd', 0x8b020020, 'x1', 'a2'],
  ]) {
    const {model, opts} = makeArm64Fixture([
      {mn:'add',ops:'x0, ' + source + ', x2',word},
      {mn:'ret',word:0xd65f03c0},
    ], {name:'-[Bag update:]'});
    const notes = {vars:new Map([['0x10000:a3',slot]])};
    const result = decompile(model, {...opts, notes, globalDataDisplay:true, allowGeneralObjcWasm:true});
    assert.equal(result.engine, 'wasm');
    assert.ok(result.pseudocode.includes('return ' + fallback + ' + ' + slot + ';'), result.pseudocode);
    assert.ok(!result.pseudocode.includes(slot + ' + ' + slot), result.pseudocode);
  }
});

test('#10212 a manual receiver fallback does not take another argument’s explicit name', () => {
  const {model, opts} = makeArm64Fixture([
    {mn:'add',ops:'x0, x0, x2',word:0x8b020000},
    {mn:'add',ops:'x0, x0, x3',word:0x8b030000},
    {mn:'ret',word:0xd65f03c0},
  ], {name:'-[Bag update:by:]'});
  const notes = {vars:new Map([['0x10000:a3','self'], ['0x10000:a4','a1']])};
  const result = decompile(model, {...opts, notes, globalDataDisplay:true, allowGeneralObjcWasm:true});
  assert.equal(result.engine, 'wasm');
  assert.match(result.pseudocode, /\ba1_1 \+ self\b/);
  assert.match(result.pseudocode, /\+ a1;/);
});

test('#10212 manual IMP renames keep distinct physical operands', () => {
  const {model, opts} = makeArm64Fixture([
    {mn:'add',ops:'x0, x0, x2',word:0x8b020000},
    {mn:'ret',word:0xd65f03c0},
  ], {name:'-[Bag update:]'});
  for (const [names, left, right] of [
    [{a1:'a3'}, 'a3', 'a3_1'],
    [{a1:'buyer', self:'shadow', a3:'buyer'}, 'buyer', 'buyer_1'],
    [{a3:'buyer', self:'shadow', a1:'buyer'}, 'buyer', 'buyer_1'],
    [{a1:'a3', a3:'self'}, 'a3', 'self'],
  ]) {
    const notes = {vars:new Map(Object.entries(names).map(([key, value]) => ['0x10000:' + key, value]))};
    const result = decompile(model, {...opts, notes, globalDataDisplay:true, allowGeneralObjcWasm:true});
    assert.equal(result.engine, 'wasm');
    assert.ok(result.pseudocode.includes('(uint64_t ' + left + ', uint64_t a2, uint64_t ' + right + ')'), result.pseudocode);
    assert.ok(result.pseudocode.includes('return ' + left + ' + ' + right + ';'), result.pseudocode);
  }
});

test('#10212 manual IMP renames leave unary message selectors intact', async () => {
  const {BASE} = await import('../helpers/objc-macho-image.mjs');
  const notes = new NoteStore(null);
  notes.setVarName(BASE, 'a1', 'customer', {save:false});
  const last = await verifiedDispatch('last', '@16@0:8', '_objc_msgSend$self', false, {notes});
  assert.equal(last.wasmAccelerated, true);
  const receiver = last.pseudocode.match(/\b(v\d+) = ([^;\n]+);\s*return \[\1 self\];/);
  assert.ok(receiver, last.pseudocode);
  checkAliasReceiver(last.pseudocode, receiver[2], 'customer');
});

test('#10212 manual IMP renames leave keyword message selectors intact', async () => {
  const {BASE} = await import('../helpers/objc-macho-image.mjs');
  const notes = new NoteStore(null);
  notes.setVarName(BASE, 'a1', 'customer', {save:false});
  notes.setVarName(BASE, 'a3', 'item', {save:false});
  const update = await verifiedDispatch('update:', '@24@0:8@16', '_objc_msgSend$self:', false, {notes});
  assert.equal(update.wasmAccelerated, true);
  const receiver = update.pseudocode.match(/\b(v\d+) = ([^;\n]+);\s*return \[\1 self:item\];/);
  assert.ok(receiver, update.pseudocode);
  checkAliasReceiver(update.pseudocode, receiver[2], 'customer');
});

test('REG-VOID-SUPER-SELREF verified void IMP retains selector reads and dispatch in the interactive query', async () => {
  const { BASE, buildObjcImage } = await import('../helpers/objc-macho-image.mjs');
  const { bytes, address } = buildObjcImage();
  bytes.set(new TextEncoder().encode('open\0'), 0x1000);
  const name = '-[AppDelegate open]';
  let dispatch = '_objc_msgSendSuper2';
  const symbolFor = a => a === BASE ? name : a === BASE + 0x100n ? dispatch : null;
  const { model } = makeArm64Fixture([
    {mn:'sub', ops:'sp, sp, #48', word:0xd100c3ff},
    {mn:'stp', ops:'x20, x19, [sp, #16]', word:0xa9014ff4},
    {mn:'stp', ops:'x29, x30, [sp, #32]', word:0xa9027bfd},
    {mn:'add', ops:'x29, sp, #32', word:0x910083fd},
    {mn:'mov', ops:'x19, x0', word:0xaa0003f3},
    {mn:'adrp', ops:'x8, #0x100004000', word:0x90000028},
    {mn:'ldr', ops:'x8, [x8, #0x120]', word:0xf9409108},
    {mn:'stp', ops:'x0, x8, [sp]', word:0xa90023e0},
    {mn:'adrp', ops:'x8, #0x100004000', word:0x90000028},
    {mn:'ldr', ops:'x1, [x8, #0x130]', word:0xf9409901},
    {mn:'mov', ops:'x0, sp', word:0x910003e0},
    {mn:'bl', ops:'#0x100000100', word:0x94000035},
    {mn:'adrp', ops:'x8, #0x100004000', word:0x90000028},
    {mn:'ldrsw', ops:'x8, [x8, #0xef4]', word:0xb98ef508},
    {mn:'strb', ops:'wzr, [x19, x8]', word:0x38286a7f},
    {mn:'ldp', ops:'x29, x30, [sp, #32]', word:0xa9427bfd},
    {mn:'ldp', ops:'x20, x19, [sp, #16]', word:0xa9414ff4},
    {mn:'add', ops:'sp, sp, #48', word:0x9100c3ff},
    {mn:'ret', word:0xd65f03c0},
  ], {baseAddr:BASE, name, symbolFor});
  model.addressRefs = [{addr:address.sel, load:true, row:9}];
  const app = {
    store:{get:k => k === 'architecture' ? 'arm64' : null},
    symbols:{nameAt:symbolFor, gen:1}, readBytes:()=>null,
    objcRuntime:{methodsByIMP:new Map([[String(BASE), [{imp:BASE, selector:'open', types:'v16@0:8',
      raw:{name, implementationProven:true}}]]])},
    backend:{gen:1, binaryId:'bin_sha256_' + 'b'.repeat(64), formatId:'macho', file:new Blob([bytes]),
      platformInfo:{capability:{architecture:'arm64'}}},
    async analyzeFunction() { return {model, startAddress:BASE, completeness:{complete:true}}; },
  };
  const adapter = createAppAnalysisQueryAdapter(app);
  const view = async opts => (await adapter.decompile(null, BASE, {globalDataDisplay:true, ...opts})).value;
  for (const autoWasm of [false, true]) {
    const shown = await view({autoWasm});
    assert.match(shown.pseudocode, /\[super open\] \/\* initial selector \*\//);
    assert.match(shown.pseudocode, /void __AppDelegate_open_\(id self, SEL _cmd\)/);
    assert.match(shown.pseudocode, /\*\(uint64_t\*\)unk_100004130/);
    assert.match(shown.pseudocode, /self.*unk_100004EF4.*= 0;/);
    assert.doesNotMatch(shown.pseudocode, /return [^;]/);
    assert.ok(shown.lossReasons.includes('unknown-call-arguments'));
  }
  const baseline = (await view({})).pseudocode;
  const notes = app.notes = new NoteStore(null);
  app.symbols.originalExact = a => a === BASE ? {name} : null;
  app.symbols.nameAt = a => notes.nameOf(a) || symbolFor(a);
  for (const alias of ['displayName', '表示名']) {
    notes.setName(BASE, alias, {save:false});
    app.symbols.gen++;
    const renamed = (await view({})).pseudocode;
    assert.match(renamed, /\[super open\]/, renamed);
    assert.ok(renamed.includes(alias), renamed);
    assert.equal(renamed.slice(renamed.indexOf('\n{')), baseline.slice(baseline.indexOf('\n{')));
  }
  app.symbols.originalExact = () => null;
  app.symbols.gen++;
  assert.doesNotMatch((await view({})).pseudocode, /\[super open\]/);
  app.symbols.recoveredNames = new Map([[BASE, name]]);
  app.symbols.gen++;
  assert.match((await view({})).pseudocode, /\[super open\]/);
  notes.setName(BASE, '', {save:false});
  app.symbols.gen++;
  assert.equal((await view({})).pseudocode, baseline);
  assert.doesNotMatch((await view({objcSyntax:'c'})).pseudocode, /\[super open\]/);
  // A regular message can embed parameter names. Preserve the typed IMP
  // and runtime operands rather than replacing it with opaque text.
  dispatch = '_objc_msgSend';
  app.symbols.gen++;
  const ordinary = await view({});
  assert.match(ordinary.pseudocode, /void __AppDelegate_open_\(id self, SEL _cmd\)/);
  assert.match(ordinary.pseudocode, /_objc_msgSend\(/);
  dispatch = '_objc_msgSendSuper2';
  model.addressRefs = [{addr:address.selBad, load:true, row:9}];
  app.symbols.gen++;
  assert.doesNotMatch((await view({})).pseudocode, /\[super open\]/);
});

test('REG-ARM64-QUERY-AUTO: a manual JS result cannot satisfy a later WASM-only query', async () => {
  const { model } = makeArm64Fixture([
    { mn:'add', ops:'w0, w0, w1', word:0x0b010000 },
    { mn:'ret', word:0xd65f03c0 },
  ]);
  const manual = {engine:'js', pseudocode:'int manual(void) { return 0; }'};
  const app = {
    store:{ get:k => k === 'architecture' ? 'arm64' : null },
    symbols:{gen:1, nameAt:()=>null},
    async analyzeFunction() { return {model, startAddress:0x10000n, decompiler:manual}; },
  };
  const api = createAppAnalysisQueryAdapter(app);
  const read = opts => api.decompile(null, 0x10000n, opts);
  assert.equal((await read({})).value.pseudocode, manual.pseudocode);
  const automatic = await read({autoWasm:true});
  assert.equal(automatic.value.wasmAccelerated, true);
  assert.notEqual(automatic.value.pseudocode,manual.pseudocode);
  const {model:missing} = makeArm64Fixture([{mn:'ret'}]);
  app.analyzeFunction = async () => ({model:missing, startAddress:0x10000n});
  await assert.rejects(read({autoWasm:true,globalDataDisplay:true}), {code:'AUTO_WASM_REQUIRED'});
  assert.ok((await read({globalDataDisplay:true})).value.pseudocode);
});

test('display of an already cached function uses its current ASCII or Japanese alias, not its stored signature', async () => {
  const {displayCachedFunctionName} = await import('../../js/decompiler/wasm-user-overlay.js');
  const projection = {name:'old_label',pseudocode:'int old_label(void) {\n/* old_label() */',
    lines:[{text:'int old_label(void) {'}, {text:'/* old_label() */'}]};
  for (const alias of ['new_label', '展示']) {
    const opts = {globalDataDisplay:true,cachedDisplay:true,notes:{names:new Map([['256',alias]])},
      addr:256n,name:'old_label',originalNameAt:()=>null};
    const shown = displayCachedFunctionName(projection,opts.addr,opts.notes);
    assert.equal(shown.lines[0].text,'int '+alias+'(void) {');
    assert.equal(shown.lines[1].text,'/* old_label() */');
    const unrelated = {...projection, name:'helperA'};
    assert.equal(displayCachedFunctionName(unrelated,opts.addr,opts.notes),unrelated);
    assert.equal(projection.lines[0].text,'int old_label(void) {');
  }
});

test('renaming a function is reflected in a cached query result and never changes plain source export', async () => {
  const {model, opts} = makeArm64Fixture([{mn:'ret',word:0xd65f03c0}]);
  const frozen = decompile(model, opts);
  const api = createAppAnalysisQueryAdapter({ getDecompile:async () => frozen,
    notes:{names:new Map([[String(opts.addr),'new_user_name']])} });
  const displayed = await api.decompile(null,opts.addr,{globalDataDisplay:true});
  assert.match(displayed.value.pseudocode,/\bnew_user_name\s*\(/);
  assert.ok(displayed.value.lines.some(l => /\bnew_user_name\s*\(/.test(l.text ?? l)));
  assert.equal((await api.decompile(null,opts.addr,{})).value.pseudocode,frozen.pseudocode);
  assert.doesNotMatch(frozen.pseudocode,/new_user_name/);
});

test('a cached recursive, non-identifier or ObjC function keeps a safe signature with its display label', async () => {
  const {displayCachedFunctionName:show}=await import('../../js/decompiler/wasm-user-overlay.js');
  const project=(sig,body,name,alias)=>show({name,pseudocode:sig+'\n'+body,
    lines:[{kind:'sig',text:sig},{text:body}]},256n,{names:new Map([['256',alias]])});
  const f='int old(void) {';
  for(const alias of ['read next','_Atomic','read */ next']) {
    const out=project(f,' return 1;','old',alias);
    assert.ok(out.pseudocode.includes(f+' /* display name: '+alias.replace('*/','* /')+' */'));
  }
  assert.match(project('int 前の名前(void) {',' return 1;','前の名前','新しい名前').pseudocode,/int 新しい名前\(/);
  assert.match(project('void -[Demo hello](void) {',' return;','-[Demo hello]','挨拶').pseudocode,/\[Demo hello\].*display name: 挨拶/);
  const scoped=project('int Demo::method(void) {',' return 1;','Demo::method','new_method');
  assert.equal(scoped.lines[0].text,'int Demo::method(void) { /* display name: new_method */');
  const recursive=project(f,' return old();','old','other');
  assert.equal(recursive.lines[0].text,'int old(void) { /* display name: other */');
  assert.equal(recursive.lines[1].text,' return old();');
});
test('an in-flight decompile never applies notes from another file at the same address', async () => {
  const {model,opts}=makeArm64Fixture([{mn:'ret',word:0xd65f03c0}]);
  const frozen=decompile(model,opts);
  let release;
  const app={backend:{gen:1},notes:{names:new Map()},getDecompile:()=>new Promise(r=>{release=r;})};
  const pending=createAppAnalysisQueryAdapter(app).decompile(null,opts.addr,{globalDataDisplay:true});
  await new Promise(resolve=>setImmediate(resolve));
  app.backend.gen++; app.notes={names:new Map([[String(opts.addr),'only_in_B']])};
  release(frozen); const result=await pending;
  assert.doesNotMatch(result.value?.pseudocode ?? '',/only_in_B/);
});

test('REG-OBJC-BOOL-FORWARD: a verified B40 IMP returns in GP while its dynamic send stays unresolved', async () => {
  const selector = 'application:openURL:options:';
  const target = '_objc_msgSend$' + selector;
  const invoke = types => verifiedDispatch(selector, types, target, false, {autoWasm:true, classLoad:true, engineOnly:true});
  const result = await invoke('B40@0:8@16@24@32');
  assert.equal(result.wasmAccelerated, true);
  assert.match(result.pseudocode, /bool -\[Bag application:openURL:options:\]\(id self, SEL _cmd, id a3, id a4, id a5\)/);
  assert.match(result.pseudocode, /return \[\w+ application:a3 openURL:a4 options:a5\]/);
  assert.doesNotMatch(result.pseudocode, /unresolved GP\/FP return/);
  assert.ok(result.lossReasons.includes('unknown-call-arguments'));
  for (const types of ['', 'B40@0:8@16d24@32', 'B32@0:8@16@24']) {
    const unknown = await invoke(types);
    assert.doesNotMatch(unknown.pseudocode, /bool -\[Bag|options:a5/);
  }
});

test('REG-OBJC-BOOL-FORWARD: restore only a verified unused suffix and keep physical arguments in scope', async () => {
  const {objcDisplaySignature, objcDeclaration} = await import('../../js/types.js');
  const selector = 'application:openURL:options:';
  const name = '+[Bag ' + selector + ']';
  const method = {imp:42n, selector, types:'B40@0:8@16@24@32', raw:{name, implementationProven:true}};
  const declaration = objcDeclaration({store:{get:()=> 'arm64'}, objcRuntime:{methodsByIMP:new Map([['42', [method]]])}}, 42n);
  const sig = 'bool ' + name + '(uint64_t a1, uint64_t a2, uint64_t a3, uint64_t a4)';
  const project = (text, body) => objcDisplaySignature({
    pseudocode:text + '\n{\n    ' + body + '\n}', lines:[{kind:'sig',text,row:4}],
  }, declaration);
  const result = project(sig, '[provider handleOpenURL:a4];');
  assert.equal(result.signature, 'bool ' + name + '(id self, SEL _cmd, id a3, id a4, id a5)');
  assert.equal(result.lines[0].row, 4);
  assert.match(project(sig, 'return call(a1, a2, a4);').signature, /id a1, SEL a2/);
  for (const custom of [sig.replace('a4', 'customer'), sig.replace('a4', 'a5'), sig.replace('a1', 'void *a1')]) {
    assert.equal(project(custom, 'return 1;').lines[0].text, custom);
  }
  assert.equal(project(sig, 'int a5 = 1; return a5;').lines[0].text, sig);
});

// REG-OBJC-CLASS-ABI: +[LineSDKBridgeObjc application:openURL:options:]
// loads the receiver through X8 and branches to a selector stub. The name
// alone does not establish the receiver, selector, or dispatch pointer.
test('REG-OBJC-CLASS-ABI: require a linked X0 receiver and an intact X1/X16 stub', async () => {
  const {wasmObjcClassCallRefs} = await import('../../js/core/hex-engine-bridge.js');
  const words = [0xb000a4a8, 0xf9410500, 0x141903c8];
  const stub = [0xb0007121, 0xf947ec21, 0x90004030, 0xf943d610, 0xd61f0200];
  const read = (w, s, target = 0x101acf3e0n) =>
    wasmObjcClassCallRefs(0x10148e4b8n, target, Uint32Array.from(w), Uint32Array.from(s));
  // PR #10250, review 5089299709: format: and format:,... share
  // @24@0:8@16. A stack argument prevents a fixed-arity binding.
  for (const store of [0xf90003e2, 0xa9000fe2, 0xf90007e2, 0xfd0003e0]) {
    assert.equal(read([words[0], words[1], store, words[2] - 1], stub), null);
  }
  assert.deepEqual(read(words, stub), [0x102923208n, 0x1028f4fd8n, 0x1022d37a8n]);
  assert.equal(read(words, stub, 0x101acf400n), null);
  assert.equal(read([words[0], words[1] + 1, words[2]], stub), null);
  assert.equal(read(words, [...stub.slice(0, 4), 0xd61f0220]), null);
  assert.equal(read(words, stub.slice(0, 4)), null);
});

test('REG-OBJC-CLASS-ABI: conflicting encodings, class and category overrides stay uncertain', async () => {
  const {objcClassCallAbi} = await import('../../js/analysis/query/app-adapter.js');
  const owner = 'Router', selector = 'handleURL:';
  const m = {className:owner, selector, types:'v24@0:8@16', imp:42n, classMethod:true,
    source:'class', raw:{implementationProven:true, name:'+[' + owner + ' ' + selector + ']'}};
  const classes = [m];
  const index = {methodsBySelector:new Map([['+:' + selector, classes]]),
    methodsByIMP:new Map([['42', [m]]])};
  const check = () => objcClassCallAbi({store:{get:() => 'arm64'}, objcRuntime:index}, owner, selector);
  assert.deepEqual(check(), {argCount:3, returnType:'void'});
  for (const invalid of ['v24@0:8@24', 'v24@0:8@?16@24', 'v24@0:8@16...', 'v24@0:8@16\0', 'v32@0:8@16@24']) {
    m.types = invalid;
    assert.equal(check(), null);
  }
  m.types = 'v24@0:8@16';
  index.protocolRequirementsBySelector = new Map([['+:' + selector, [{selector, types:'v24@0:8@?16'}]]]);
  assert.equal(check(), null);
  index.protocolRequirementsBySelector.clear();
  classes.push({...m, source:'category'});
  assert.equal(check(), null);
  classes.pop();
  index.methodsBySelector.set('-:' + selector, [{...m, types:'v24@0:8d16'}]);
  assert.equal(check(), null);
  index.methodsBySelector.delete('-:' + selector);
  m.raw.implementationProven = false;
  assert.equal(check(), null);
  m.raw.implementationProven = true;
  m.types = 'v24@0:8d16';
  assert.equal(check(), null);
  m.types = 'v24@0:8@16';
  m.className = 'Other';
  assert.equal(check(), null);
});

test('REG-OBJC-MULTI-CLASS: prove each receiver across BL and reject alternate entries or shared targets', async () => {
  const {wasmObjcClassCallRefs} = await import('../../js/core/hex-engine-bridge.js');
  const base = 0x1016406d8n, first = 0x101b1a220n, second = 0x101b166c0n;
  const bl = (i, target) => 0x94000000 + Number((target - base) / 4n) - i;
  const stubs = new Map([
    [first, [0xb0006f61, 0xf945b421, 0xb0003dd0, 0xf943d610, 0xd61f0200]],
    [second, [0x90006f81, 0xf9464821, 0xb0003df0, 0xf943d610, 0xd61f0200]],
  ]);
  // Reduced from GULAppDelegateSwizzler. X20 holds the classref page.
  // X27 holds the second load across a call after X20 is overwritten.
  const words = [
    0xf0009714, 0xf9414680, 0xaa1803e2, 0xaa1503e3, bl(4, first),
    0xf941469b, 0xaa0003f4, bl(7, 0x101ac38f8n),
    0x910003e3, 0xaa1b03e0, 0xaa1803e2, bl(11, second),
    0xd63f0320, 0xd65f03c0, // BLR X25 remains independent
  ];
  const refs = (target, w = words) =>
    wasmObjcClassCallRefs(base, target, Uint32Array.from(w), Uint32Array.from(stubs.get(target)));
  const firstRefs = [0x102923288n, 0x102907b68n, 0x1022d37a8n];
  assert.deepEqual(refs(first), firstRefs);
  assert.deepEqual(refs(second), [0x102923288n, 0x102906c90n, 0x1022d37a8n]);
  assert.equal(refs(first, words.with(12, bl(12, first))), null);
  assert.equal(refs(first, words.with(12, 0x17fffff8)), null); // B back into first send
  assert.equal(refs(first, words.with(12, 0xd61f0320)), null); // BR X25
  assert.equal(refs(first, words.with(3, 0xf9014680)), null); // non-stack store
  assert.equal(refs(second, words.with(5, 0xf9414689).with(9, 0xaa0903e0)), null); // X9 across BL
  const clobbered = words.with(6, 0xaa0003fb); // MOV X27,X0
  assert.equal(refs(second, clobbered), null);
  assert.deepEqual(refs(first, clobbered), firstRefs);
  assert.equal(refs(second, words.with(5, 0xb941469b)), null); // LDR W27
  assert.equal(refs(second, words.slice(0, 12)), null); // incomplete function
});

test('REG-OBJC-MULTI-CLASS: link SEL/object and SEL/block declarations independently in the interactive query', async () => {
  const {BASE, buildObjcImage} = await import('../helpers/objc-macho-image.mjs');
  const {bytes} = buildObjcImage({classStubs:true});
  const start = BASE + 0x800n, first = BASE + 0x2000n, second = BASE + 0x2020n;
  const name = '-[AppDelegate perform:action:]';
  const symbols = new Map([[start, name], [first, '_objc_msgSend$load:object:'], [second, '_objc_msgSend$tell:callback:']]);
  const symbolFor = addr => symbols.get(addr) ?? null;
  bytes.set(new TextEncoder().encode('load:object:\0'), 0x1000);
  bytes.set(new TextEncoder().encode('tell:callback:\0'), 0x1011);
  const image = new Uint32Array(bytes.buffer, 0, 0x4000 / 4);
  for (const [off, sel] of [[0x2000, 0xf9409821], [0x2020, 0xf9409c21]]) {
    image.set([0xd0000001, sel, 0xd0000010, 0xf9420210, 0xd61f0200], off / 4);
  }
  const {model} = makeArm64Fixture([
    {mn:'stp', ops:'x29, x30, [sp, #-48]!', word:0xa9bd7bfd},
    {mn:'stp', ops:'x20, x21, [sp, #16]', word:0xa90157f4},
    {mn:'stp', ops:'x27, x28, [sp, #32]', word:0xa90273fb},
    {mn:'mov', ops:'x29, sp', word:0x910003fd},
    {mn:'mov', ops:'x21, x2', word:0xaa0203f5},
    {mn:'mov', ops:'x28, x3', word:0xaa0303fc},
    {mn:'mov', ops:'x3, x0', word:0xaa0003e3},
    {mn:'adrp', ops:'x20, #0x100004000', word:0x90000034},
    {mn:'ldr', ops:'x0, [x20, #0x108]', word:0xf9408680},
    {mn:'bl', ops:'#0x100002000', word:0x940005f7},
    {mn:'ldr', ops:'x27, [x20, #0x108]', word:0xf940869b},
    {mn:'mov', ops:'x0, x27', word:0xaa1b03e0},
    {mn:'mov', ops:'x2, x21', word:0xaa1503e2},
    {mn:'mov', ops:'x3, x28', word:0xaa1c03e3},
    {mn:'bl', ops:'#0x100002020', word:0x940005fa},
    {mn:'ldp', ops:'x27, x28, [sp, #32]', word:0xa94273fb},
    {mn:'ldp', ops:'x20, x21, [sp, #16]', word:0xa94157f4},
    {mn:'ldp', ops:'x29, x30, [sp], #48', word:0xa8c37bfd},
    {mn:'ret', word:0xd65f03c0},
  ], {baseAddr:start, name, symbolFor});
  image.set(model.instructions.map(ins => ins.word), 0x800 / 4);
  const methodsByIMP = new Map(), methodsBySelector = new Map();
  const declare = (imp, selector, types, classMethod = true) => {
    const raw = {name:(classMethod ? '+' : '-') + '[AppDelegate ' + selector + ']', implementationProven:true};
    const m = {className:'AppDelegate', selector, types, imp, raw, source:'class', classMethod};
    methodsByIMP.set(String(imp), [m]);
    methodsBySelector.set((classMethod ? '+:' : '-:') + selector, [m]);
    return m;
  };
  declare(start, 'perform:action:', 'v32@0:8:16@?24', false);
  const load = declare(start + 0x100n, 'load:object:', '@32@0:8:16@24');
  const tell = declare(start + 0x200n, 'tell:callback:', 'v32@0:8:16@?24');
  const sections = [{addr:start, offset:0x800n, size:0x800n, exec:true}, {addr:first, offset:0x2000n, size:0x200n, exec:true}];
  const app = {
    engineOnly:true, store:{get:k => k === 'architecture' ? 'arm64' : null},
    symbols:{nameAt:symbolFor, gen:1}, objcRuntime:{methodsByIMP,methodsBySelector},
    backend:{gen:1, formatId:'macho', file:new Blob([bytes]), fileBytes:bytes, sections,
      platformInfo:{capability:{architecture:'arm64'}}},
    async analyzeFunction() { return {model, startAddress:start, completeness:{complete:true}}; },
  };
  const adapter = createAppAnalysisQueryAdapter(app);
  const run = async () => (await adapter.decompile(null, start, {globalDataDisplay:true, autoWasm:true})).value;
  const result = await run();
  assert.equal(result.wasmAccelerated, true);
  assert.ok(!result.lossReasons.includes('unknown-call-arguments'));
  assert.match(result.pseudocode, /load:a3 object:(?:a1|self)/);
  assert.match(result.pseudocode, /tell:a3 callback:a4/);
  const loadText=String.raw`\*\(uint64_t\s*\*\)unk_100004108`;
  assert.equal(result.pseudocode.match(new RegExp(loadText,'g'))?.length,2);
  // Both displayed receivers must be separate live loads in order: the
  // later send must consume the second load *after* the first send, never
  // reuse or hoist the earlier receiver. Formatting whitespace is immaterial.
  const rows=result.pseudocode.split('\n').map(s=>s.trim()).filter(Boolean);
  const sendRows=[rows.findIndex(s=>s.includes(' load:a3 object:')),rows.findIndex(s=>s.includes(' tell:a3 callback:'))];
  assert.ok(sendRows[0]>=0 && sendRows[1]>sendRows[0],result.pseudocode);
  let previous=-1;
  const receivers=new Set();
  for(const row of sendRows) {
    const send=rows[row];
    if (!new RegExp(loadText).test(send)) {
      const receiver=/^\[([A-Za-z_]\w*)\s/.exec(send)?.[1];
      assert.ok(receiver && !receivers.has(receiver),result.pseudocode);
      receivers.add(receiver);
      const def=new RegExp('\\b'+receiver+'\\s*=\\s*'+loadText+';');
      const between=rows.slice(previous+1,row);
      const defs=between.filter(s=>def.test(s));
      assert.equal(defs.length,1,result.pseudocode);
      const later=between.slice(between.indexOf(defs[0])+1).join('\n');
      assert.doesNotMatch(later,new RegExp('\\b'+receiver+'\\s*='),result.pseudocode);
    }
    previous=row;
  }
  tell.types = 'v32@0:8:16@?20'; // misaligned block argument
  const missingBlock = await run();
  assert.ok(missingBlock.lossReasons.includes('unknown-call-arguments'));
  assert.match(missingBlock.pseudocode, /load:a3 object:(?:a1|self)/);
  tell.types = 'v32@0:8:16@?24';
  load.raw.implementationProven = false;
  const missingLoad = await run();
  assert.ok(missingLoad.lossReasons.includes('unknown-call-arguments'));
  assert.match(missingLoad.pseudocode, /tell:a3 callback:a4/);
  load.raw.implementationProven = true;
  methodsBySelector.set('-:tell:callback:', [{...tell, types:'v32@0:8:16@24'}]);
  assert.ok((await run()).lossReasons.includes('unknown-call-arguments'));
  methodsBySelector.delete('-:tell:callback:');
  image[0x2024 / 4] = 0xf9409821; // wrong selector for the second stub
  app.backend.file = new Blob([bytes]);
  app.backend.gen++;
  assert.ok((await run()).lossReasons.includes('unknown-call-arguments'));
});

test('REG-OVERLAY-NOTES: automatic and manual display agree on a reserved parameter alias', () => {
  const { model, opts } = makeArm64Fixture([
    { mn:'add', ops:'w0, w0, #1', word:0x11000400 },
    { mn:'ret', word:0xd65f03c0 },
  ]);
  const notes = new NoteStore('overlay-keywords', [], { memoryOnly:true });
  for (const autoWasm of [false, true]) {
    for (const [alias, expected] of [['delete', 'a1'], ['delete_count', 'delete_count']]) {
      notes.vars.set('65536:a1', alias);
      const result = decompile(model, { ...opts, notes, autoWasm });
      assert.equal(result.engine, 'wasm');
      assert.ok(result.pseudocode.includes('uint64_t ' + expected + ')'), result.pseudocode);
      assert.ok(result.pseudocode.includes('return ' + expected + ' + 1;'), result.pseudocode);
      assert.equal(notes.varName(65536n, 'a1'), alias);
    }
  }
});

test('REG-NATIVE-NOTE-LIMIT: a normalized UTF-8 note cannot abort automatic ARM64 decompilation', async () => {
  const { nativeOverlayOptions } = await import('../../js/decompiler/wasm-user-overlay.js');
  const { model, opts } = makeArm64Fixture([
    { mn:'add', ops:'w0, w0, #1', word:0x11000400 }, { mn:'ret', word:0xd65f03c0 },
  ]);
  const notes = new NoteStore('native-boundary', [], { memoryOnly:true });
  for (const raw of ['x'.repeat(191), 'x'.repeat(190) + '\\', '漢'.repeat(63) + 'x\\',
    '漢'.repeat(64), 'x'.repeat(188) + '??/', 'x'.repeat(190) + '\\\r\nmore']) {
    notes.setComment(opts.addr, raw, { save:false });
    const result = decompile(model, { ...opts, notes, autoWasm:true });
    assert.equal(result.engine, 'wasm');
    assert.match(result.pseudocode, /return a1 \+ 1;/);
    const packed = nativeOverlayOptions({ autoWasm:true, notes }, opts.addr).notes.comments.get(opts.addr);
    assert.ok(Buffer.byteLength(packed) <= 191);
    assert.doesNotMatch(packed, /(?:\\|\?\?\/)\s*$|\uFFFD/);
    assert.ok(packed.startsWith(raw.slice(0, 60)));
    if (raw === 'x'.repeat(191)) assert.equal(packed, raw);
    assert.equal(notes.comment(opts.addr), raw);
  }
});

test('REG-PRIMARY-ALIAS: a saved display alias cannot reach the native primary name', async () => {
  const { model, opts } = makeArm64Fixture([
    { mn:'add', ops:'w0, w0, #1', word:0x11000400 }, { mn:'ret', word:0xd65f03c0 },
  ]);
  for (const alias of ['return', 'Box<>bad', 'Game::~return', '-[Game setScore::]', 'score']) {
    const notes = new NoteStore('primary-name', [], { memoryOnly:true });
    notes.setName(opts.addr, alias, { save:false });
    const adapter = createAppAnalysisQueryAdapter({
      notes, symbols:{ nameAt:() => notes.nameOf(opts.addr), originalExact:() => ({name:opts.name}) },
      async analyzeFunction() { return { model, startAddress:opts.addr, completeness:{complete:true} }; },
    });
    for (const autoWasm of [true, false]) {
      const result = (await adapter.decompile(null, opts.addr, { autoWasm })).value;
      assert.match(result.pseudocode, alias === 'score' ? / score\(/ : / sub_10000\(/, result.pseudocode);
      assert.equal(notes.nameOf(opts.addr), alias);
    }
  }
});

test('REG-VAR-ALIAS: storage, import, editor and native packing share the 63-byte variable rule', async () => {
  const { isPseudocodeVarName } = await import('../../js/ui/decompiler-provenance.js');
  const { nativeOverlayOptions } = await import('../../js/decompiler/wasm-user-overlay.js');
  const notes = new NoteStore('var-validation', [], { memoryOnly:true });
  const key = '65536:a1', ok = 'v'.repeat(63);
  for (const bad of ['delete', 'v'.repeat(64), '3bad', 'a b']) {
    notes.vars.set(key, 'previous');
    assert.equal(notes.setVarName(65536n, 'a1', bad, { save:false }), false);
    assert.equal(notes.vars.get(key), 'previous');
    assert.equal(isPseudocodeVarName(bad), false);
    notes.fromJSON(JSON.stringify({vars:{[key]:bad}}));
    assert.equal(notes.vars.get(key), 'previous');
    notes.replaceAll({vars:{[key]:bad}}, {save:false});
    assert.equal(notes.vars.has(key), false);
    notes.vars.set(key, bad);
    assert.equal(nativeOverlayOptions({autoWasm:true, notes}, 65536n).notes.vars.size, 0);
    assert.equal(notes.setVarName(65536n, 'a1', ok, { save:false }), true);
    assert.equal(notes.vars.get(key), ok);
    assert.equal(nativeOverlayOptions({autoWasm:true, notes}, 65536n).notes.vars.get(key), ok);
    notes.vars.set(key, bad);
    assert.equal(notes.setVarName(65536n, 'a1', '', { save:false }), true);
    assert.equal(notes.vars.has(key), false);
  }
});

test('REG-ALIAS-CAP: primary names have 127 bytes and calls have 511, preserving the display label', async () => {
  const { nativeOverlayOptions } = await import('../../js/decompiler/wasm-user-overlay.js');
  const { model, opts } = makeArm64Fixture([
    { mn:'add', ops:'w0, w0, #1', word:0x11000400 }, { mn:'ret', word:0xd65f03c0 },
  ]);
  const notes = new NoteStore('alias-cap', [], { memoryOnly:true });
  for (const size of [128, 127, 256]) {
    const name = 'x'.repeat(size);
    notes.setName(opts.addr, name);
    const result = decompile(model, { ...opts, notes, autoWasm:true });
    assert.equal(result.engine, 'wasm');
    assert.match(result.pseudocode, /return a1 \+ 1;/);
    assert.equal(notes.nameOf(opts.addr), name);
    const displayed = decompile(model, { ...opts, notes, name, autoWasm:true, globalDataDisplay:true });
    assert.ok(displayed.pseudocode.includes(name + '('), displayed.pseudocode);
    const names = new Map([[opts.addr,name],[0x11000n,'y'.repeat(511)],[0x12000n,'z'.repeat(512)]]);
    const packed = nativeOverlayOptions({autoWasm:true, notes:{ names }}, opts.addr).notes.names;
    assert.equal(packed.has(opts.addr), size === 127);
    assert.equal(packed.get(0x11000n), 'y'.repeat(511));
    assert.equal(packed.has(0x12000n), false);
  }
});

test('REG-INTEGER-TEMPLATE: query modes preserve Buffer<16>::size and reject broken arguments', async () => {
  const { model, opts } = makeArm64Fixture([
    { mn:'add', ops:'w0, w0, #1', word:0x11000400 }, { mn:'ret', word:0xd65f03c0 },
  ]);
  for (const alias of ['Buffer<16>::size','Buffer<16bad>::size','Buffer<16>bad','Buffer<16','Buffer<>::size']) {
    const notes = new NoteStore('integer-template', [], {memoryOnly:true});
    notes.setName(opts.addr, alias);
    const adapter = createAppAnalysisQueryAdapter({
      notes, symbols:{nameAt:() => notes.nameOf(opts.addr), originalExact:() => ({name:opts.name})},
      async analyzeFunction() { return {model, startAddress:opts.addr, completeness:{complete:true}}; },
    });
    for (const autoWasm of [true,false]) {
      const result = (await adapter.decompile(null, opts.addr, {autoWasm})).value;
      assert.match(result.pseudocode, alias === 'Buffer<16>::size' ? / Buffer_16___size\(/ : / sub_10000\(/, result.pseudocode);
    }
  }
});

function queryAliasFixture() {
  const { model, opts } = makeArm64Fixture([
    { mn:'add', ops:'w0, w0, #1', word:0x11000400 }, { mn:'ret', word:0xd65f03c0 },
  ], {name:'original_name'});
  const notes = new NoteStore('primary-alias', [], {memoryOnly:true});
  const adapter = createAppAnalysisQueryAdapter({
    notes, symbols:{nameAt:() => notes.nameOf(opts.addr), originalExact:() => ({name:opts.name})},
    async analyzeFunction() { return {model, startAddress:opts.addr, completeness:{complete:true}}; },
  });
  return {model,opts,notes,adapter};
}

test('REG-QUERY-CAP: two 128-byte aliases never emit their shared prefix as the declaration', async () => {
  const {opts,notes,adapter} = queryAliasFixture();
  for (const suffix of ['a','b']) {
    notes.setName(opts.addr, 'x'.repeat(127) + suffix);
    const result = (await adapter.decompile(null,opts.addr,{})).value;
    assert.match(result.pseudocode, / original_name\(/, result.pseudocode);
  }
});

test('REG-QUERY-CAP: direct display can label the verified declaration without originalNameAt', () => {
  const {model,opts,notes} = queryAliasFixture();
  const alias = 'x'.repeat(128);
  notes.setName(opts.addr, alias);
  const result = decompile(model,{...opts, notes, autoWasm:true, globalDataDisplay:true});
  assert.ok(result.pseudocode.includes(alias + '('), result.pseudocode);
});

test('REG-TEMPLATE-LIST: nested types and literal arguments consume the entire saved name', async () => {
  const {sanitizeSymbolName} = await import('../../js/decompiler/wasm-user-overlay.js');
  const {opts,notes,adapter} = queryAliasFixture();
  for (const arg of ['0x10','16u','true','false','-16','int,16','ns::Box<int,16>,false']) {
    const alias = 'Buffer<' + arg + '>::size';
    assert.equal(sanitizeSymbolName(alias), alias);
    notes.setName(opts.addr, alias);
    for (const autoWasm of [true,false]) {
      const result = (await adapter.decompile(null,opts.addr,{autoWasm})).value;
      assert.match(result.pseudocode, / Buffer_\w+size\(/, result.pseudocode);
    }
  }
  for (const arg of ['0x','16uu','-','int,',',int','int,,16','16bad','Box<int,>','true!','int>oops']) {
    assert.equal(sanitizeSymbolName('Buffer<' + arg + '>::size'), null, arg);
  }
});

test('REG-TEMPLATE-IDENTITY: converted names include the address and preserve the display label', async () => {
  const {notes,opts,adapter} = queryAliasFixture();
  const {sanitizePrimaryName} = await import('../../js/decompiler/wasm-user-overlay.js');
  for (const name of ['Buffer<A,B>::size','Buffer<int, 16>::size','Buffer< ns::Box<int,\t16> , true >::size']) {
    notes.setName(opts.addr,name);
    notes.setName(0x20000n,'Buffer_A_B___size');
    const code = (await adapter.decompile(null,opts.addr,{})).value.pseudocode;
    assert.match(code,/ Buffer_\w*10000\w*size\(/,code);
    assert.doesNotMatch(code,/ Buffer_A_B___size\(/);
    const display = (await adapter.decompile(null,opts.addr,{globalDataDisplay:true})).value.pseudocode;
    assert.ok(display.includes(notes.nameOf(opts.addr)),display);
    assert.notEqual(sanitizePrimaryName(name,0x10000n),sanitizePrimaryName(name,0x20000n));
  }
  assert.equal(sanitizePrimaryName('x'.repeat(119)+'<A,B>',opts.addr),null);
  for (const arg of ['A, ',' ,B','int, 16 junk','A , , B','A,\nB']) {
    assert.equal(sanitizePrimaryName('Buffer<'+arg+'>::size',opts.addr),null);
  }
});

test('REG-TEMPLATE-CALL: converted definitions and direct calls agree without shadowing literal aliases', async () => {
  const {nativeOverlayOptions} = await import('../../js/decompiler/wasm-user-overlay.js');
  const notes = new NoteStore('template-calls',[],{memoryOnly:true});
  const names = [[0x10000n,'Buffer<A,B>::size'],[0x20000n,'Buffer_at_10000_A_B___size']];
  for (const [addr,name] of names) notes.setName(addr,name);
  const identifiers = [];
  for (const [addr,name] of names) {
    const {model,opts} = makeArm64Fixture([{mn:'add',ops:'w0, w0, #1',word:0x11000400},{mn:'ret',word:0xd65f03c0}],
      {baseAddr:addr,name:'sub_' + addr.toString(16)});
    const adapter = createAppAnalysisQueryAdapter({notes,symbols:{nameAt:a=>notes.nameOf(a),originalExact:()=>({name:opts.name})},
      async analyzeFunction() { return {model,startAddress:addr,completeness:{complete:true}}; }});
    const code = (await adapter.decompile(null,addr,{})).value.pseudocode;
    const id = code.match(/\b(Buffer_\w+|alias_\w+)\(/)?.[1];
    assert.ok(id,code);
    identifiers.push(id);
    assert.ok((await adapter.decompile(null,addr,{globalDataDisplay:true})).value.pseudocode.includes(name));
  }
  assert.notEqual(identifiers[0],identifiers[1]);
  for (let i=0;i<names.length;i++) {
    const target = names[i][0], baseAddr = target - 0x1000n;
    const {model,opts} = makeArm64Fixture([{mn:'bl',ops:'#0x'+target.toString(16),word:0x94000400},{mn:'ret',word:0xd65f03c0}],{baseAddr});
    for (const autoWasm of [true,false]) {
      const code = decompile(model,{...opts,autoWasm,notes}).pseudocode;
      assert.ok(code.includes(identifiers[i]+'('),code);
    }
    assert.equal(nativeOverlayOptions({autoWasm:true,notes},baseAddr).notes.names.get(target),identifiers[i]);
  }
});

function markerQuery(notes, originals = new Map()) {
  return async (target, {call = false, globalDataDisplay = false, unit = false} = {}) => {
    const baseAddr = call ? target - 0x1000n : target;
    const first = call ? {mn:'bl', ops:'#0x' + target.toString(16), word:0x94000400}
      : {mn:'add', ops:'w0, w0, #1', word:0x11000400};
    const {model} = makeArm64Fixture([first, {mn:'ret',word:0xd65f03c0}],
      {baseAddr, name:'sub_' + baseAddr.toString(16)});
    const adapter = createAppAnalysisQueryAdapter({
      notes,
      symbols:{
        nameAt:a => notes.nameOf(a) ?? originals.get(a) ?? 'sub_' + a.toString(16),
        originalExact:a => ({name:originals.get(a)}),
      },
      async analyzeFunction() { return {model,startAddress:baseAddr,completeness:{complete:true}}; },
    });
    if (unit) {
      const result = await adapter.translationUnit(null,[baseAddr],{autoWasm:true});
      return result.value.functions[0].originalPseudocode;
    }
    const result = (await adapter.decompile(null,baseAddr,{autoWasm:true,globalDataDisplay})).value;
    assert.equal(typeof result.pseudocode,'string');
    return result.pseudocode;
  };
}

test('REG-ORIGINAL-MARKER: a literal original symbol cannot shadow a saved template in definitions or calls', async () => {
  const notes = new NoteStore('original-marker',[],{memoryOnly:true});
  notes.setName(0x10000n,'Buffer<A,B>::size');
  const literal = 'Buffer_at_10000_A_B___size';
  const query = markerQuery(notes,new Map([[0x20000n,literal]]));
  for (const [addr,id] of [[0x10000n,literal],[0x20000n,'alias_at_20000_' + literal]]) {
    for (const call of [false,true]) {
      const code = await query(addr,{call});
      assert.match(code,new RegExp('\\b' + id + '\\('),code);
    }
  }
});

test('REG-VERSIONED-MARKER: versioned originals cannot shadow a saved template in WASM calls', async () => {
  const notes = new NoteStore('versioned-marker',[],{memoryOnly:true});
  notes.setName(0x10000n,'Buffer<A,B>::size');
  const literal = 'Buffer_at_10000_A_B___size';
  const prefix = 'alias_at_20000_';
  for (const [suffix,expected] of [
    ['@GLIBC_2.17',prefix + literal + '_GLIBC_2_17'],
    ['@@GLIBC_2.17',prefix + literal + '__GLIBC_2_17'],
    ['@' + 'x'.repeat(130),prefix],
    ['@bad\nversion',prefix],
    ['\t',prefix],
  ]) {
    const query = markerQuery(notes,new Map([[0x20000n,literal + suffix]]));
    for (const call of [false,true]) {
      assert.match(await query(0x10000n,{call}),/\bBuffer_at_10000_A_B___size\(/);
      const code = await query(0x20000n,{call});
      assert.match(code,new RegExp('\\b' + expected + '\\('),code);
      assert.doesNotMatch(code,/\bBuffer_at_10000_A_B___size\(/);
    }
  }
  const {nativeOriginalName} = await import('../../js/decompiler/wasm-user-overlay.js');
  assert.equal(nativeOriginalName('printf@GLIBC_2.17',0x20000n),'printf@GLIBC_2.17');
});

test('REG-REJECTED-CALL-ALIAS: rejected display names never become direct calls in either query', async () => {
  const notes = new NoteStore('rejected-call-alias',[],{memoryOnly:true});
  const query = markerQuery(notes,new Map([[0x20000n,'Buffer_at_10000_A_B___size@GLIBC_2.17']]));
  for (const label of ['bogus@GLIBC_2.17','return','x'.repeat(128)]) {
    notes.setName(0x20000n,label);
    for (const unit of [false,true]) {
      for (const call of [false,true]) {
        const code = await query(0x20000n,{unit,call});
        assert.match(code,/\bsub_20000\(/,code);
        assert.doesNotMatch(code,/\b(?:bogus|return|x+)\(/);
      }
    }
    assert.equal(notes.nameOf(0x20000n),label);
  }
});

test('REG-UNIT-MARKER: translation unit producers agree with WASM definitions and direct calls', async () => {
  const notes = new NoteStore('unit-marker',[],{memoryOnly:true});
  notes.setName(0x10000n,'Buffer<A,B>::size');
  const query = markerQuery(notes,new Map([[0x20000n,'Buffer_at_10000_A_B___size@GLIBC_2.17']]));
  for (const call of [false,true]) {
    assert.match(await query(0x20000n,{call,unit:true}),/\balias_at_20000_Buffer_at_10000_A_B___size_GLIBC_2_17\(/);
    assert.match(await query(0x10000n,{call,unit:true}),/\bBuffer_at_10000_A_B___size\(/);
  }
});

test('REG-COMPACT-MARKER: preserve literal aliases at the escape boundary and show the full label', async () => {
  const notes = new NoteStore('compact-marker',[],{memoryOnly:true});
  const query = markerQuery(notes);
  const prefix = 'parse_at_dead_', marker = 'alias_at_20000_';
  for (const length of [127 - marker.length,128 - marker.length,124]) {
    const alias = prefix + 'x'.repeat(length - prefix.length);
    notes.setName(0x20000n,alias);
    const id = marker.length + length <= 127 ? marker + alias : marker;
    for (const call of [false,true]) {
      const code = await query(0x20000n,{call});
      assert.match(code,new RegExp('\\b' + id + '\\('),code);
    }
    const display = await query(0x20000n,{globalDataDisplay:true});
    assert.ok(display.includes(alias + '('),display);
  }
});
