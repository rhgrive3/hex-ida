import test from 'node:test';
import assert from 'node:assert/strict';

import { buildSemanticModel, makeInstruction } from '../../js/blocks.js';
import { decompile } from '../../js/decompile.js';
import { decompileSemantic } from '../../js/decompiler/semantic-core.js';
import { analyzeSemanticFunction } from '../../js/analysis/semantic-function.js';
import { createAppAnalysisQueryAdapter } from '../../js/analysis/query/app-adapter.js';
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
