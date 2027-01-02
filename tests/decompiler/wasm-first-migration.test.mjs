import test from 'node:test';
import assert from 'node:assert/strict';

import { buildSemanticModel } from '../../js/blocks.js';
import { wasmDecompileArm64Function } from '../../js/core/hex-engine-bridge.js';
import { decompile, decompileWithProof } from '../../js/decompile.js';
import { EMPTY_NOTES, NoteStore } from '../../js/names.js';
import {
  DARWIN_ARM64_ABI,
  DARWIN_SWIFT_ARM64_ABI,
  semanticAbiAdapter,
} from '../../js/targets/abi/index.js';
import {
  getFallbackCounts,
  getWasmCallCounts,
  resetAllTelemetry,
} from '../../js/core/wasm-telemetry.js';
import { assertFixtureC } from '../../tools/decompiler/quality/fixture-c-oracle.mjs';
import { attributeEngine } from '../../tools/validation/reexec/subject.mjs';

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

function assertWasmAttributed(res, contextLabel) {
  assert.equal(res.wasmAccelerated, true, `${contextLabel}: must stay on WASM path`);
  assert.equal(typeof res.pseudocode, 'string', `${contextLabel}: pseudocode must be a string`);
  assert.ok(res.pseudocode.trim().length > 0, `${contextLabel}: pseudocode must be non-empty`);
  assert.ok(Array.isArray(res.lines) && res.lines.length > 0, `${contextLabel}: lines must be populated`);
  const calls = getWasmCallCounts();
  const fallbacks = getFallbackCounts();
  assert.equal(calls.decompile_result_wasm ?? 0, 1, `${contextLabel}: expected exactly 1 decompile_result_wasm`);
  assert.equal(fallbacks['decompile_result:js'] ?? 0, 0, `${contextLabel}: must not fall back to JS`);
  assert.equal(attributeEngine(calls, fallbacks), 'wasm', `${contextLabel}: engine attribution must be wasm`);
}

function assertJsAttributed(res, contextLabel) {
  assert.notEqual(res.wasmAccelerated, true, `${contextLabel}: must bypass WASM and route to JS`);
  const calls = getWasmCallCounts();
  const fallbacks = getFallbackCounts();
  assert.equal(calls.decompile_result_wasm ?? 0, 0, `${contextLabel}: must not record decompile_result_wasm`);
  assert.equal(fallbacks['decompile_result:js'] ?? 0, 1, `${contextLabel}: expected exactly 1 decompile_result:js`);
  assert.equal(attributeEngine(calls, fallbacks), 'js', `${contextLabel}: engine attribution must be js`);
}

function makeRichNotes(addr, {
  fnName = 'calc_sum',
  retType = 'int64_t',
  varRenames = [['a1', 'lhs'], ['a2', 'rhs']],
  argTypes = [],
  comment = 'adds two inputs',
  structs = [{ name: 'Player', fields: [{ name: 'health', offset: 0x10, type: 'int32_t' }] }],
} = {}) {
  const notes = new NoteStore(null);
  notes.setName(addr, fnName, { save: false });
  notes.setType(addr, 'ret', retType, { save: false });
  for (const [k, name] of varRenames) {
    notes.setVarName(addr, k, name, { save: false });
  }
  for (const [k, type] of argTypes) {
    notes.setType(addr, k, type, { save: false });
  }
  notes.setComment(addr, comment, { save: false });
  notes.structs = structs;
  return notes;
}

// ============================================================================
// 1. Active user notes (ARM64 & x86_64) stay on WASM
// ============================================================================

test('ARM64: active NoteStore (renames, return type, var renames, struct fields, comments) stays on WASM', () => {
  const { model, opts } = makeArm64Fixture([
    { mn: 'add', ops: 'w0, w0, w1', word: 0x0b010000 },
    { mn: 'ret', ops: '', word: 0xd65f03c0 },
  ], { baseAddr: 0x10000n, name: 'sub_10000' });

  const notes = makeRichNotes(0x10000n);
  resetAllTelemetry();
  const res = decompile(model, { ...opts, notes });
  assertWasmAttributed(res, 'ARM64 active NoteStore');

  // Struct field access with typed pointer parameter also stays on WASM
  const { model: structModel, opts: structOpts } = makeArm64Fixture([
    { mn: 'ldr', ops: 'w0, [x0, #0x10]', word: 0xb9401000 },
    { mn: 'ret', ops: '', word: 0xd65f03c0 },
  ], { baseAddr: 0x10200n, name: 'get_health' });
  const structNotes = makeRichNotes(0x10200n, {
    fnName: 'player_get_health',
    retType: 'int32_t',
    varRenames: [['a1', 'player']],
    argTypes: [['a1', 'Player *']],
    comment: 'reads Player.health at +0x10',
  });
  resetAllTelemetry();
  const structRes = decompile(structModel, { ...structOpts, notes: structNotes });
  assertWasmAttributed(structRes, 'ARM64 struct-field NoteStore');

  // Custom note provider object stays on WASM
  const customProvider = {
    nameOf: () => 'provider_add',
    typeOf: (_fn, k) => (k === 'ret' ? 'int64_t' : null),
    varName: (_fn, k) => (k === 'a1' ? 'first_arg' : null),
    comment: () => 'provider comment',
  };
  resetAllTelemetry();
  const providerRes = decompile(model, { ...opts, notes: customProvider });
  assertWasmAttributed(providerRes, 'ARM64 custom notes provider');

  // EMPTY_NOTES continues to stay on WASM
  resetAllTelemetry();
  const emptyRes = decompile(model, { ...opts, notes: EMPTY_NOTES });
  assertWasmAttributed(emptyRes, 'ARM64 EMPTY_NOTES');
});

test('x86_64: active NoteStore (renames, return type, var renames, struct fields, comments) stays on WASM', () => {
  const { model, opts } = makeX86_64Fixture([
    { mn: 'lea', ops: 'eax, [rdi + rsi]', rawBytes: [0x8d, 0x04, 0x37] },
    { mn: 'ret', ops: '', rawBytes: [0xc3] },
  ], { baseAddr: 0x401000n, name: 'sub_401000' });

  const notes = makeRichNotes(0x401000n, {
    fnName: 'x86_calc_sum',
    comment: 'x86_64 sum comment',
  });
  resetAllTelemetry();
  const res = decompile(model, { ...opts, notes });
  assertWasmAttributed(res, 'x86_64 active NoteStore');

  // Struct field load on x86_64: mov eax, [rdi + 0x10] ; ret
  const { model: structModel, opts: structOpts } = makeX86_64Fixture([
    { mn: 'mov', ops: 'eax, [rdi + 0x10]', rawBytes: [0x8b, 0x47, 0x10] },
    { mn: 'ret', ops: '', rawBytes: [0xc3] },
  ], { baseAddr: 0x402000n, name: 'get_health_x86' });
  const structNotes = makeRichNotes(0x402000n, {
    fnName: 'x86_player_get_health',
    retType: 'int32_t',
    varRenames: [['a1', 'player']],
    argTypes: [['a1', 'Player *']],
    comment: 'reads Player.health on x86_64',
  });
  resetAllTelemetry();
  const structRes = decompile(structModel, { ...structOpts, notes: structNotes });
  assertWasmAttributed(structRes, 'x86_64 struct-field NoteStore');
});

// ============================================================================
// 2. objcSyntax: 'c' stays on WASM
// ============================================================================

test('objcSyntax: "c" stays on WASM for ARM64, ObjC methods (with allowGeneralObjcWasm), and x86_64', () => {
  const { model: armModel, opts: armOpts } = makeArm64Fixture([
    { mn: 'add', ops: 'w0, w0, w1', word: 0x0b010000 },
    { mn: 'ret', ops: '', word: 0xd65f03c0 },
  ], { baseAddr: 0x10000n, name: 'sub_10000' });

  resetAllTelemetry();
  const armRes = decompile(armModel, { ...armOpts, objcSyntax: 'c' });
  assertWasmAttributed(armRes, 'ARM64 objcSyntax:c');

  const { model: objcModel, opts: objcOpts } = makeArm64Fixture([
    { mn: 'add', ops: 'w0, w0, w2', word: 0x0b020000 },
    { mn: 'ret', ops: '', word: 0xd65f03c0 },
  ], { baseAddr: 0x100004000n, name: '-[MyViewController updateCount:]' });

  resetAllTelemetry();
  const objcRes = decompile(objcModel, {
    ...objcOpts,
    objcSyntax: 'c',
    allowGeneralObjcWasm: true,
  });
  assertWasmAttributed(objcRes, 'ARM64 ObjC method objcSyntax:c');

  const { model: x86Model, opts: x86Opts } = makeX86_64Fixture([
    { mn: 'lea', ops: 'eax, [rdi + rsi]', rawBytes: [0x8d, 0x04, 0x37] },
    { mn: 'ret', ops: '', rawBytes: [0xc3] },
  ], { baseAddr: 0x401000n, name: 'add_x86' });

  resetAllTelemetry();
  const x86Res = decompile(x86Model, { ...x86Opts, objcSyntax: 'c' });
  assertWasmAttributed(x86Res, 'x86_64 objcSyntax:c');
});

// ============================================================================
// 3. beginner: true stays on WASM
// ============================================================================

test('beginner: true stays on WASM for ARM64 and x86_64', () => {
  const { model: armModel, opts: armOpts } = makeArm64Fixture([
    { mn: 'add', ops: 'w0, w0, w1', word: 0x0b010000 },
    { mn: 'ret', ops: '', word: 0xd65f03c0 },
  ], { baseAddr: 0x10000n, name: 'sub_10000' });

  resetAllTelemetry();
  const armRes = decompile(armModel, { ...armOpts, beginner: true });
  assertWasmAttributed(armRes, 'ARM64 beginner:true');

  const { model: x86Model, opts: x86Opts } = makeX86_64Fixture([
    { mn: 'lea', ops: 'eax, [rdi + rsi]', rawBytes: [0x8d, 0x04, 0x37] },
    { mn: 'ret', ops: '', rawBytes: [0xc3] },
  ], { baseAddr: 0x401000n, name: 'add_x86' });

  resetAllTelemetry();
  const x86Res = decompile(x86Model, { ...x86Opts, beginner: true });
  assertWasmAttributed(x86Res, 'x86_64 beginner:true');
});

// ============================================================================
// 4. cxxEvidence (without opts.ir) stays on WASM
// ============================================================================

test('cxxEvidence (without opts.ir) stays on WASM for ARM64 and x86_64', () => {
  const cxxEvidence = {
    receiver: {
      receiverRole: 'this',
      completeness: 'complete',
      className: 'Player',
      typeName: 'Player *',
      functionAddress: 0x10000n,
      abiBinding: { argumentIndex: 0, register: 'x0' },
    },
    virtualSlots: [],
  };

  const { model: armModel, opts: armOpts } = makeArm64Fixture([
    { mn: 'ldr', ops: 'w0, [x0, #0x10]', word: 0xb9401000 },
    { mn: 'ret', ops: '', word: 0xd65f03c0 },
  ], { baseAddr: 0x10000n, name: '_ZNK6Player5getHpEv' });

  resetAllTelemetry();
  const armRes = decompile(armModel, { ...armOpts, cxxEvidence });
  assertWasmAttributed(armRes, 'ARM64 cxxEvidence');

  const { model: x86Model, opts: x86Opts } = makeX86_64Fixture([
    { mn: 'mov', ops: 'eax, [rdi + 0x10]', rawBytes: [0x8b, 0x47, 0x10] },
    { mn: 'ret', ops: '', rawBytes: [0xc3] },
  ], { baseAddr: 0x401000n, name: '_ZNK6Player5getHpEv' });

  resetAllTelemetry();
  const x86Res = decompile(x86Model, {
    ...x86Opts,
    cxxEvidence: {
      ...cxxEvidence,
      receiver: {
        ...cxxEvidence.receiver,
        functionAddress: 0x401000n,
        abiBinding: { argumentIndex: 0, register: 'rdi' },
      },
    },
  });
  assertWasmAttributed(x86Res, 'x86_64 cxxEvidence');
});

// ============================================================================
// 5. abiAdapter (including DARWIN_SWIFT_ARM64_ABI, without opts.ir) stays on WASM
// ============================================================================

test('abiAdapter (DARWIN_ARM64_ABI & DARWIN_SWIFT_ARM64_ABI without opts.ir) stays on WASM', () => {
  // add x0, x0, x20 ; add x0, x0, #1 ; ret
  const { model: swiftModel, opts: swiftOpts } = makeArm64Fixture([
    { mn: 'add', ops: 'x0, x0, x20', word: 0x8b140000 },
    { mn: 'add', ops: 'x0, x0, #1', word: 0x91000400 },
    { mn: 'ret', ops: '', word: 0xd65f03c0 },
  ], { baseAddr: 0x100004000n, name: '$s4Demo3FooC3addyS2iF' });

  resetAllTelemetry();
  const swiftRes = decompile(swiftModel, { ...swiftOpts, abiAdapter: DARWIN_SWIFT_ARM64_ABI });
  assertWasmAttributed(swiftRes, 'ARM64 DARWIN_SWIFT_ARM64_ABI');
  assert.match(swiftRes.pseudocode, /\bswift_self\b/, 'Swift ABI WASM decompile should expose swift_self');

  // Stripped symbol with DARWIN_SWIFT_ARM64_ABI also stays on WASM
  const { model: strippedModel, opts: strippedOpts } = makeArm64Fixture([
    { mn: 'ldr', ops: 'x0, [x20, #0x10]', word: 0xf9400a80 },
    { mn: 'ret', ops: '', word: 0xd65f03c0 },
  ], { baseAddr: 0x100005000n, name: 'sub_100005000' });

  resetAllTelemetry();
  const strippedSwiftRes = decompile(strippedModel, { ...strippedOpts, abiAdapter: DARWIN_SWIFT_ARM64_ABI });
  assertWasmAttributed(strippedSwiftRes, 'ARM64 stripped DARWIN_SWIFT_ARM64_ABI');

  // Standard DARWIN_ARM64_ABI stays on WASM
  const { model: darwinModel, opts: darwinOpts } = makeArm64Fixture([
    { mn: 'add', ops: 'w0, w0, w1', word: 0x0b010000 },
    { mn: 'ret', ops: '', word: 0xd65f03c0 },
  ], { baseAddr: 0x100006000n, name: 'sub_100006000' });

  resetAllTelemetry();
  const darwinRes = decompile(darwinModel, { ...darwinOpts, abiAdapter: DARWIN_ARM64_ABI });
  assertWasmAttributed(darwinRes, 'ARM64 DARWIN_ARM64_ABI');
});

test('REG-SWIFT-MODEL-ABI: automatic X20 and X22 inputs require Swift evidence', () => {
  const { model, opts } = makeArm64Fixture([
    { mn: 'add', ops: 'x0, x0, x20', word: 0x8b140000 },
    { mn: 'add', ops: 'x0, x0, x22', word: 0x8b160000 },
    { mn: 'ret', ops: '', word: 0xd65f03c0 },
  ], { name: 'swift_task' });
  const run = (abiAdapter, overrides = {}) =>
    decompile({ ...model, abiAdapter }, { ...opts, autoWasm: true, ...overrides });
  const swift = DARWIN_SWIFT_ARM64_ABI;
  const adapter = semanticAbiAdapter(swift, { architecture: 'arm64', platform: 'ios' });
  for (const evidence of [swift, adapter]) {
    resetAllTelemetry();
    const result = run(evidence);
    assertWasmAttributed(result, 'Swift model ABI');
    assert.match(result.pseudocode, /swift_task\(uint64_t a1, uint64_t swift_self, uint64_t swift_async\)/);
    assert.match(result.pseudocode, /return a1 \+ swift_self \+ swift_async;/);
  }
  for (const [evidence, overrides] of [
    [undefined], [DARWIN_ARM64_ABI], [{ id: swift.id }],
    [semanticAbiAdapter(swift, { architecture: 'arm64', platform: 'linux' })],
    [swift, { arch: 'arm64_32' }],
    [swift, { abiAdapter: DARWIN_ARM64_ABI }],
    [swift, { functionPrototype: { callingConvention: 'cdecl' } }],
  ]) {
    resetAllTelemetry();
    assert.throws(() => run(evidence, overrides), { code: 'AUTO_WASM_REQUIRED', domain: 'decompile' });
    assert.equal(getFallbackCounts()['decompile:ir_v2_callee_saved_input'], 1);
    assert.equal(getFallbackCounts()['decompile_result:js'] ?? 0, 0);
  }
  resetAllTelemetry();
  assertJsAttributed(run(swift, { autoWasm: false, _engine: 'js' }), 'explicit manual JS');
});

// ============================================================================
// 6. shouldAbort pre/post check behavior matching existing callers
// ============================================================================

test('shouldAbort: returning false stays on WASM and polls shouldAbort', () => {
  const { model, opts } = makeArm64Fixture([
    { mn: 'add', ops: 'w0, w0, w1', word: 0x0b010000 },
    { mn: 'ret', ops: '', word: 0xd65f03c0 },
  ], { baseAddr: 0x10000n, name: 'sub_10000' });

  let polls = 0;
  resetAllTelemetry();
  const res = decompile(model, {
    ...opts,
    shouldAbort: () => {
      polls += 1;
      return false;
    },
  });
  assertWasmAttributed(res, 'ARM64 shouldAbort:()=>false');
  assert.ok(polls >= 1, 'shouldAbort must be polled at least once on WASM path');
});

test('shouldAbort: throwing AbortError (name or code) propagates without falling back to JS', () => {
  const { model, opts } = makeArm64Fixture([
    { mn: 'add', ops: 'w0, w0, w1', word: 0x0b010000 },
    { mn: 'ret', ops: '', word: 0xd65f03c0 },
  ], { baseAddr: 0x10000n, name: 'sub_10000' });

  // Pre-WASM throw with err.name = 'AbortError'
  resetAllTelemetry();
  assert.throws(
    () => decompile(model, {
      ...opts,
      shouldAbort: () => {
        const err = new Error('aborted');
        err.name = 'AbortError';
        throw err;
      },
    }),
    (err) => err?.name === 'AbortError',
  );
  assert.equal(getFallbackCounts()['decompile_result:js'] ?? 0, 0, 'pre-WASM AbortError must not fall back to JS');

  // Pre-WASM throw with err.code = 'ABORT_ERR'
  resetAllTelemetry();
  assert.throws(
    () => decompile(model, {
      ...opts,
      shouldAbort: () => {
        const err = new Error('aborted by code');
        err.code = 'ABORT_ERR';
        throw err;
      },
    }),
    (err) => err?.code === 'ABORT_ERR',
  );
  assert.equal(getFallbackCounts()['decompile_result:js'] ?? 0, 0, 'ABORT_ERR must not fall back to JS');

  // Post-WASM throw (returns false on pre-check, throws AbortError on post-check)
  let calls = 0;
  resetAllTelemetry();
  let postThrew = false;
  try {
    const res = decompile(model, {
      ...opts,
      shouldAbort: () => {
        calls += 1;
        if (calls >= 2) {
          const err = new Error('post-wasm aborted');
          err.name = 'AbortError';
          throw err;
        }
        return false;
      },
    });
    // If only a single pre-check is performed, result must still be WASM-accelerated.
    assert.equal(calls, 1);
    assertWasmAttributed(res, 'single pre-check shouldAbort');
  } catch (err) {
    postThrew = true;
    assert.equal(err?.name, 'AbortError', 'post-WASM AbortError must propagate intact');
    assert.equal(getFallbackCounts()['decompile_result:js'] ?? 0, 0, 'post-WASM AbortError must not fall back to JS');
  }
  assert.ok(calls >= 1, 'shouldAbort must be consulted');
  if (calls >= 2) assert.equal(postThrew, true, 'post-WASM AbortError must not be swallowed');
});

test('shouldAbort: returning true aborts cleanly without falling back to JS legacy', () => {
  const { model, opts } = makeArm64Fixture([
    { mn: 'add', ops: 'w0, w0, w1', word: 0x0b010000 },
    { mn: 'ret', ops: '', word: 0xd65f03c0 },
  ], { baseAddr: 0x10000n, name: 'sub_10000' });

  // Pre-WASM boolean abort
  let prePolls = 0;
  resetAllTelemetry();
  let preOutcome = null;
  let preError = null;
  try {
    preOutcome = decompile(model, {
      ...opts,
      shouldAbort: () => {
        prePolls += 1;
        return true;
      },
    });
  } catch (err) {
    preError = err;
  }
  assert.ok(prePolls >= 1, 'shouldAbort must be polled');
  assert.equal(getFallbackCounts()['decompile_result:js'] ?? 0, 0, 'shouldAbort:()=>true must not fall back to JS');
  if (preError) {
    assert.ok(
      preError.name === 'AbortError' || preError.code === 'ABORT_ERR',
      `unexpected non-AbortError thrown on shouldAbort:()=>true: ${preError}`,
    );
  } else {
    assert.ok(
      preOutcome === null || preOutcome?.aborted === true || preOutcome?.wasmAccelerated === true,
      'clean non-throwing abort must return null, { aborted: true }, or WASM result',
    );
  }

  // Post-WASM boolean abort (false on 1st call, true on 2nd call)
  let postPolls = 0;
  resetAllTelemetry();
  let postOutcome = null;
  let postError = null;
  try {
    postOutcome = decompile(model, {
      ...opts,
      shouldAbort: () => {
        postPolls += 1;
        return postPolls >= 2;
      },
    });
  } catch (err) {
    postError = err;
  }
  assert.ok(postPolls >= 1, 'shouldAbort must be polled');
  assert.equal(getFallbackCounts()['decompile_result:js'] ?? 0, 0, 'post-WASM shouldAbort:()=>true must not fall back to JS');
  if (postError) {
    assert.ok(
      postError.name === 'AbortError' || postError.code === 'ABORT_ERR',
      `unexpected non-AbortError thrown on post-WASM abort: ${postError}`,
    );
  } else {
    assert.ok(
      postOutcome === null || postOutcome?.aborted === true || postOutcome?.wasmAccelerated === true,
      'clean non-throwing post-WASM abort must return null, { aborted: true }, or WASM result',
    );
  }
});

// ============================================================================
// 7. Explicit fallback gates still route to JS
// ============================================================================

test('explicit fallback gates (forceLegacyDecompiler, semanticIR=false, phase8PrepareProof, HEX_ENGINE=js) still route to JS', async () => {
  const { model: armModel, opts: armOpts } = makeArm64Fixture([
    { mn: 'add', ops: 'w0, w0, w1', word: 0x0b010000 },
    { mn: 'ret', ops: '', word: 0xd65f03c0 },
  ], { baseAddr: 0x10000n, name: 'sub_10000' });

  // 1) forceLegacyDecompiler: true
  resetAllTelemetry();
  const legacyRes = decompile(armModel, { ...armOpts, forceLegacyDecompiler: true });
  assertJsAttributed(legacyRes, 'forceLegacyDecompiler:true');

  // 2) semanticIR: false
  resetAllTelemetry();
  const noSemRes = decompile(armModel, { ...armOpts, semanticIR: false });
  assertJsAttributed(noSemRes, 'semanticIR:false');

  // 3) phase8PrepareProof: true & decompileWithProof()
  resetAllTelemetry();
  const proofPrepRes = decompile(armModel, { ...armOpts, phase8PrepareProof: true });
  assertJsAttributed(proofPrepRes, 'phase8PrepareProof:true');

  resetAllTelemetry();
  const proofRes = await decompileWithProof(armModel, armOpts);
  assert.notEqual(proofRes.wasmAccelerated, true, 'decompileWithProof must bypass WASM');
  assert.notEqual(
    proofRes.proofOptimization?.reason,
    'semantic-projection-required',
    'decompileWithProof must run on JS semantic IR, not WASM shortcut',
  );

  // 4) opts._engine: 'js'
  resetAllTelemetry();
  const optEngineJs = decompile(armModel, { ...armOpts, _engine: 'js' });
  assertJsAttributed(optEngineJs, 'opts._engine:js');

  // 5) process.env.HEX_ENGINE = 'js' (ARM64 & x86_64)
  const prevEnv = process.env.HEX_ENGINE;
  const prevGlobal = globalThis.HEX_ENGINE;
  try {
    delete globalThis.HEX_ENGINE;
    process.env.HEX_ENGINE = 'js';

    resetAllTelemetry();
    const envArmRes = decompile(armModel, armOpts);
    assertJsAttributed(envArmRes, 'HEX_ENGINE=js (ARM64)');

    const { model: x86Model, opts: x86Opts } = makeX86_64Fixture([
      { mn: 'lea', ops: 'eax, [rdi + rsi]', rawBytes: [0x8d, 0x04, 0x37] },
      { mn: 'ret', ops: '', rawBytes: [0xc3] },
    ], { baseAddr: 0x401000n, name: 'add_x86' });
    resetAllTelemetry();
    const envX86Res = decompile(x86Model, x86Opts);
    assertJsAttributed(envX86Res, 'HEX_ENGINE=js (x86_64)');
  } finally {
    if (prevEnv === undefined) delete process.env.HEX_ENGINE;
    else process.env.HEX_ENGINE = prevEnv;
    if (prevGlobal === undefined) delete globalThis.HEX_ENGINE;
    else globalThis.HEX_ENGINE = prevGlobal;
  }
});

test('Round 1 regressions: struct Player *, chained x86_64 cast, cxxEvidence no this=this, opaque method fallback', () => {
  // 1. ARM64 with "struct Player *" type annotation -> field rewrite via native C++20 WASM
  const armFixture = makeArm64Fixture([
    { mn: 'ldr', ops: 'x0, [x0, #0x10]', word: 0xf9400800 },
    { mn: 'ret', ops: '', word: 0xd65f03c0 },
  ], { baseAddr: 0x100004100n, name: 'get_hp' });
  const notes = new Map();
  const types = new Map([['0x100004100:a1', 'const struct Player *']]);
  resetAllTelemetry();
  const armRes = decompile(armFixture.model, {
    ...armFixture.opts,
    notes: {
      names: notes,
      types,
      vars: new Map(),
      comments: new Map(),
      structs: [{ name: 'Player', fields: [{ offset: 16, name: 'hp', type: 'int32_t', size: 4 }] }],
    },
  });
  assertWasmAttributed(armRes, 'ARM64 const struct Player *');
  assert.match(armRes.pseudocode, /->hp\b/, `Expected ->hp rewrite, got:\n${armRes.pseudocode}`);

  // 2. x86_64 with chained cast *(uint64*)(uintptr_t)(rdi + 16) via native C++20 WASM
  const x86Fixture = makeX86_64Fixture([
    { mn: 'mov', ops: 'rax, [rdi + 0x10]', rawBytes: [0x48, 0x8b, 0x47, 0x10] },
    { mn: 'ret', ops: '', rawBytes: [0xc3] },
  ], { baseAddr: 0x402000n, name: 'x86_get_hp' });
  resetAllTelemetry();
  const x86Res = decompile(x86Fixture.model, {
    ...x86Fixture.opts,
    notes: {
      names: new Map(),
      types: new Map([['0x402000:a1', 'struct Player *']]),
      vars: new Map(),
      comments: new Map(),
      structs: [{ name: 'Player', fields: [{ offset: 16, name: 'hp', type: 'int64_t', size: 8 }] }],
    },
  });
  assertWasmAttributed(x86Res, 'x86_64 struct Player *');
  assert.match(x86Res.pseudocode, /->hp\b/, `Expected ->hp rewrite on x86_64, got:\n${x86Res.pseudocode}`);

  // 3. ARM64 cxxEvidence must not emit "uint64 this = this;"
  const cxxFixture = makeArm64Fixture([
    { mn: 'ldr', ops: 'x0, [x0, #0x10]', word: 0xf9400800 },
    { mn: 'ret', ops: '', word: 0xd65f03c0 },
  ], { baseAddr: 0x100004200n, name: 'Player_getHp' });
  resetAllTelemetry();
  const cxxRes = decompile(cxxFixture.model, {
    ...cxxFixture.opts,
    cxxEvidence: {
      className: 'Player',
      fields: [{ offset: 16, name: 'hp', type: 'int32_t' }],
    },
  });
  assertWasmAttributed(cxxRes, 'ARM64 cxxEvidence');
  assert.doesNotMatch(cxxRes.pseudocode, /\bthis\s*=\s*this\b/, `Must not emit this = this:\n${cxxRes.pseudocode}`);
  assert.equal(cxxRes.nativeWasmUserContext, true);
  // The display uses an array subscript. 2 * sizeof(uint64_t) is +16.
  // A scalar this->hp read would fetch only half of the requested bytes.
  assert.match(cxxRes.pseudocode, /^    return \(\(uint64_t\*\)this\)\[2\] \/\* at this->hp \*\/;$/m);
  assert.match(cxxRes.pseudocode, /this->hp\b/, `Expected this->hp:\n${cxxRes.pseudocode}`);
});

test('Round 2 regressions: qualified st.name, multi-qualifier const volatile struct, cxxEvidence alias fallback', () => {
  const armFixture = makeArm64Fixture([
    { mn: 'ldr', ops: 'x0, [x0, #0x10]', word: 0xf9400800 },
    { mn: 'ret', ops: '', word: 0xd65f03c0 },
  ], { baseAddr: 0x100004300n, name: 'get_hp_qual' });
  resetAllTelemetry();
  const res1 = decompile(armFixture.model, {
    ...armFixture.opts,
    notes: {
      names: new Map(),
      types: new Map([['0x100004300:a1', 'const volatile struct Player *']]),
      vars: new Map(),
      comments: new Map(),
      structs: [{ name: 'struct Player', fields: [{ offset: 16, name: 'hp', type: 'int32_t', size: 4 }] }],
    },
  });
  assertWasmAttributed(res1, 'qualified st.name');
  assert.match(res1.pseudocode, /->hp\b/);

  // The native context must retain the offsetBytes alias and the true load width.
  resetAllTelemetry();
  const res2 = decompile(armFixture.model, {
    ...armFixture.opts,
    cxxEvidence: {
      className: 'Player',
      members: [{ offsetBytes: 16, fieldName: 'hp', type: 'int32_t' }],
    },
  });
  assertWasmAttributed(res2, 'cxxEvidence alias fallback stays on WASM');
  assert.equal(res2.nativeWasmUserContext, true);
  assert.match(res2.pseudocode, /^    return \(\(uint64_t\*\)this\)\[2\] \/\* at this->hp \*\/;$/m);
  assert.match(res2.pseudocode, /->hp\b/);
});

test('Round 3 regressions: cxxEvidence explicit receiver x1 maps to a2 (never corrupts a1) and supports cxx.fields', () => {
  const armFixture = makeArm64Fixture([
    { mn: 'ldr', ops: 'w0, [x1, #0x10]', word: 0xb9401020 },
    { mn: 'ret', ops: '', word: 0xd65f03c0 },
  ], { baseAddr: 0x100004400n, name: 'get_hp_x1' });
  resetAllTelemetry();
  const res = decompile(armFixture.model, {
    ...armFixture.opts,
    cxxEvidence: {
      receiver: 'x1',
      className: 'Foo',
      fields: [{ offsetBytes: 16, fieldName: 'hp', type: 'int32_t' }],
    },
  });
  assertWasmAttributed(res, 'ARM64 cxxEvidence x1 receiver');
  // IR v2 emits stdint.h declarations. Require the complete signature
  // and a real 32-bit member read, never just a location annotation.
  assert.equal(res.nativeWasmUserContext, true);
  assert.match(res.pseudocode, /Foo\* this\b/, `Expected Foo *this on a2:\n${res.pseudocode}`);
  assert.match(res.pseudocode, /uint32_t get_hp_x1\(uint64_t a1, Foo\* this\)/, `Must not corrupt a1:\n${res.pseudocode}`);
  assert.match(res.pseudocode, /^    return \(int32_t\)this->hp;$/m);
  assert.match(res.pseudocode, /this->hp\b/, `Expected this->hp:\n${res.pseudocode}`);
});

test('Round 5 regressions: Swift receiver alias rewrite, structs:[] with plain-object types', () => {
  const swiftGenFixture = makeArm64Fixture([
    { mn: 'bl', ops: '#0x14', word: 0x94000005 },
    { mn: 'ldr', ops: 'w0, [x20, #0x10]', word: 0xb9401280 },
    { mn: 'ret', ops: '', word: 0xd65f03c0 },
  ], { baseAddr: 0x100004500n, name: '_$s4Test3FooC3barSiyF' });
  resetAllTelemetry();
  const res1 = decompile(swiftGenFixture.model, {
    ...swiftGenFixture.opts,
    cxxEvidence: {
      receiver: 'x20',
      className: 'Foo',
      fields: [{ offsetBytes: 16, fieldName: 'hp', type: 'int32_t' }],
    },
  });
  assertWasmAttributed(res1, 'Swift general-emitter cxxEvidence x20');
  assert.equal(res1.nativeWasmUserContext, true);
  assert.match(res1.pseudocode, /^    return \(int32_t\)this->hp;$/m);
  assert.match(res1.pseudocode, /->hp\b/, `Expected ->hp on Swift self:\n${res1.pseudocode}`);

  const armFixture = makeArm64Fixture([
    { mn: 'ldr', ops: 'x0, [x0, #0x10]', word: 0xf9400800 },
    { mn: 'ret', ops: '', word: 0xd65f03c0 },
  ], { baseAddr: 0x100004600n, name: 'plain_obj_types' });
  resetAllTelemetry();
  const res2 = decompile(armFixture.model, {
    ...armFixture.opts,
    notes: { structs: [], types: { a1: 'Player *' } },
  });
  assertWasmAttributed(res2, 'plain-object types with structs:[]');
  assert.equal(res2.nativeWasmUserContext, true);
  assert.match(res2.pseudocode, /plain_obj_types\(Player\* a1\)/, `Expected Player *a1:\n${res2.pseudocode}`);
});

test('#10090 ARM64 rejects stale receiver identity and keeps explicit names and types', () => {
  const { model, opts } = makeArm64Fixture([
    { mn: 'ldr', ops: 'w0, [x1, #0x10]', word: 0xb9401020 },
    { mn: 'ret', ops: '', word: 0xd65f03c0 },
  ], { name: 'load_word' });
  const receiver = { functionAddress: opts.addr, abiBinding: { register: 'x1', argumentIndex: 1 } };
  const evidence = { className: 'Player', receiver, fields: [{ byteOffset: 16, label: 'hp', type: 'int32_t' }] };
  const run = (cxxEvidence, notes) => {
    resetAllTelemetry();
    const result = decompile(model, { ...opts, cxxEvidence, notes });
    assertWasmAttributed(result, 'ARM64 scoped C++ receiver');
    return result.pseudocode;
  };
  const plain = run();
  assert.match(run(evidence), /return \(int32_t\)this->hp;/);
  assert.equal(run(), plain);
  // PR #10186 review 5057985915. A stored binding needs an address.
  // Even a shorthand x1 hint must respect its enclosing function scope.
  assert.equal(run({ ...evidence, receiver: { abiBinding: receiver.abiBinding } }), plain);
  for (const binding of [undefined, 'x1', receiver]) {
    assert.equal(run({ ...evidence, receiver: binding, functionAddress: opts.addr + 4n }), plain);
  }
  assert.equal(run({ ...evidence, receiver: 'x1', functionAddress: opts.addr }), run(evidence));
  for (const size of ['4', true, -1, 4.5, 0x100000000]) {
    const invalid = run({ ...evidence, fields: [{ ...evidence.fields[0], size }] });
    assert.doesNotMatch(invalid, /->hp\b/);
  }
  for (const change of [
    { functionAddress: opts.addr + 4n }, { completeness: 'partial' }, { uncertainty: true },
    { abiBinding: { register: 'x1', argumentIndex: 0 } },
    { abiBinding: { architecture: 'x86_64', register: 'x1', argumentIndex: 1 } },
    { abiBinding: { register: ['x1'], argumentIndex: 1 } },
    { register: 'x0' },
  ]) assert.equal(run({ ...evidence, receiver: { ...receiver, ...change } }), plain);
  const registerVars = new Map([['0x10000:x1', 'selfObj']]);
  assert.match(run(evidence, { vars: registerVars }), /return \(int32_t\)selfObj->hp;/);
  assert.doesNotMatch(run(evidence, { types: { x1: 'uint32_t *' } }), /->hp/);
  const vars = new Map([...registerVars, ['0x10000:a2', 'player']]);
  assert.match(run(evidence, { vars }), /return \(int32_t\)player->hp;/);
  const overridden = run(evidence, { vars, types: { a2: 'uint32_t *' } });
  assert.match(overridden, /uint32_t\* player/);
  assert.doesNotMatch(overridden, /this|->hp/);
});

test('#10186 ARM64 keeps foreign and incomplete bindings out of the manual overlay', () => {
  const { model, opts } = makeArm64Fixture([
    { mn: 'ldr', ops: 'w0, [x0, #16]', word: 0xb9401000 },
    { mn: 'ret', ops: '', word: 0xd65f03c0 },
  ], { name: 'read_word' });
  const run = (receiver, field = {}) => {
    resetAllTelemetry();
    const out = decompile(model, { ...opts, cxxEvidence: {
      className: 'Player', receiver,
      fields: [{ offsetBytes: 16n, name: 'hp', type: 'int32_t', ...field }],
    } });
    assertWasmAttributed(out, 'ARM64 receiver ABI');
    return out.pseudocode;
  };
  const plain = decompile(model, opts).pseudocode;
  const stored = abiBinding => ({ functionAddress: opts.addr, abiBinding });
  const valid = stored({ architecture: 'arm64', register: 'x0', argumentIndex: 0 });
  const direct = cxxEvidence => wasmDecompileArm64Function({
    words: [0xb9401000, 0xd65f03c0], baseAddr: opts.addr, funcName: opts.name,
    userOverlayOpts: { autoWasm: true, cxxEvidence },
  }).pseudocode;
  const unbound = direct(null);
  assert.doesNotMatch(unbound, /\bthis\b/);
  assert.match(direct({ className: 'Player', receiver: valid }), /Player\* this/);
  assert.match(run(valid), /return \(int32_t\)this->hp;/);
  assert.equal(run(undefined), run(valid));
  assert.equal(run('a1'), run(valid));
  for (const receiver of ['rdi', 'x9', '', false, stored({}), stored({ register: 'rdi' }),
    stored({ architecture: 'x86_64', register: 'rdi' })]) {
    assert.equal(run(receiver), plain);
    assert.equal(direct({ className: 'Player', receiver }), unbound);
  }
});

test('#10186 ARM64 field aliases must describe one numeric layout', () => {
  const { model, opts } = makeArm64Fixture([
    { mn: 'ldr', ops: 'w0, [x1, #16]', word: 0xb9401020 },
    { mn: 'ret', ops: '', word: 0xd65f03c0 },
  ]);
  const read = field => {
    const result = decompile(model, { ...opts, cxxEvidence: {
      className: 'Player', receiver: 'x1',
      members: [{ offsetBytes: 16n, fieldName: 'hp', type: 'int32_t', ...field }],
    } });
    assert.equal(result.nativeWasmUserContext, true);
    return result.pseudocode;
  };
  assert.match(read({ sizeBytes: 4, bytes: 4, offset: '0x10' }), /return \(int32_t\)this->hp;/);
  assert.match(read({ sizeBytes: 8 }), /\/\* at this->hp \*\//);
  for (const field of [{ sizeBytes: '4' }, { size: 4, bytes: 8 }, { size: 4, sizeBytes: 8 },
    { offsetBytes: [16] }, { offset: 16, byteOffset: 32 }]) {
    assert.doesNotMatch(read(field), /->hp\b/);
  }
});

test('#10186 NoteStore member types keep omitted sizes distinct from explicit layouts', () => {
  const load = (word, field) => {
    const { model, opts } = makeArm64Fixture([
      { mn: 'ldr', ops: word === 0xb9401000 ? 'w0, [x0, #16]' : 'x0, [x0, #16]', word },
      { mn: 'ret', ops: '', word: 0xd65f03c0 },
    ], { name: 'read_member' });
    resetAllTelemetry();
    const result = decompile(model, { ...opts, notes: {
      types: new Map([['0x10000:a1', 'Player *']]),
      structs: [{ name: 'Player', fields: [{ name: 'hp', offset: 16, ...field }] }],
    } });
    assertWasmAttributed(result, 'ARM64 NoteStore field width');
    assert.equal(result.nativeWasmUserContext, true);
    return result.pseudocode;
  };
  const typed = load(0xb9401000, { type: 'int32_t' });
  assert.match(typed, /^    return \(int32_t\)a1->hp;$/m);
  assert.equal(load(0xb9401000, { type: 'int32_t', size: 4 }), typed);
  for (const bytes of ['4', true]) {
    assert.doesNotMatch(load(0xb9401000, { type: 'int32_t', bytes }), /->hp\b/);
  }
  assert.match(load(0xb9401000, { type: 'int32_t', size: 8 }), /\/\* at a1->hp \*\//);
  assert.match(load(0xb9401000, { type: 'int32_t', sizeBytes: 8 }), /\/\* at a1->hp \*\//);
  assert.doesNotMatch(load(0xb9401000, { type: 'int32_t', size: 4, bytes: 8 }), /->hp\b/);
  assert.match(load(0xf9400800, { size: 8 }), /^    return \(\(uint64_t\*\)a1\)\[2\] \/\* at a1->hp \*\/;$/m);
});

test('#10186 manual ARM64 C++ overlays preserve the stride of native word accesses', () => {
  for (const store of [false, true]) {
    const { model, opts } = makeArm64Fixture([
      store ? { mn: 'str', ops: 'w1, [x0, #16]', word: 0xb9001001 }
        : { mn: 'ldr', ops: 'w0, [x0, #16]', word: 0xb9401000 },
      { mn: 'ret', ops: '', word: 0xd65f03c0 },
    ]);
    const field = { name: 'hp', type: 'uint64_t', sizeBytes: 8 };
    for (const members of [new Map([[16, field]]), [{ ...field, offset: 16 }]]) {
      const result = decompile(model, { ...opts, cxxEvidence: { receiver: 'x0', className: 'Player', members },
        notes: { varName: () => null } });
      assert.equal(result.wasmAccelerated, true);
      assert.ok(!result.nativeWasmUserContext);
      assert.match(result.pseudocode, /uint32_t\s*\*\s*this\b/);
      assert.match(result.pseudocode, store ? /this\[4\] = a2;/ : /return this\[4\];/);
      assert.doesNotMatch(result.pseudocode, /->hp/);
    }
  }
});

test('REG-AUTO-TYPE-BIND: qualified NoteStore declarations use one native batch per function', () => {
  const arm = makeArm64Fixture([
    { mn: 'ldr', ops: 'w0, [x0, #16]', word: 0xb9401000 },
    { mn: 'ret', word: 0xd65f03c0 },
  ]);
  const x86 = makeX86_64Fixture([
    { mn: 'mov', ops: 'rax, [rdi + 0x10]', rawBytes: [0x48, 0x8b, 0x47, 0x10] },
    { mn: 'ret', rawBytes: [0xc3] },
  ]);
  for (const { model, opts } of [arm, x86]) {
    const notes = {
      types: new Map([[`${opts.addr}:a1`, 'const volatile struct Player *']]),
      structs: [{ name: 'class Player **', fields: [{ name: 'health', offset: 16, type: opts.arch === 'arm64' ? 'int32_t' : 'int64_t' }] }],
    };
    const manual = decompile(model, { ...opts, preserveRegisterLevel: true, notes });
    assert.match(manual.pseudocode, /->health/);
    resetAllTelemetry();
    const automatic = decompile(model, { ...opts, preserveRegisterLevel: true, notes, autoWasm: true });
    assert.equal(automatic.nativeWasmUserContext, true);
    assert.equal(automatic.pseudocode, manual.pseudocode);
    assert.deepEqual(automatic.sourceMap, manual.sourceMap);
    assert.equal(getWasmCallCounts().user_context_types, 1);
  }
  const types = Object.fromEntries(Array.from({ length: 65 }, (_, i) => [`v${i}`, 'int']));
  const opts = { ...arm.opts, preserveRegisterLevel: true, autoWasm: true };
  assert.throws(() => decompile(arm.model, { ...opts, notes: { types } }), { code: 'AUTO_WASM_REQUIRED' });
  assert.doesNotMatch(decompile(arm.model, opts).pseudocode, /health|Player/);
});

function witnessedReturnFixture() {
  const { model, opts } = makeArm64Fixture([{ mn: 'ret', word: 0xd65f03c0 }]);
  const type = 'int32_t', paramName = 'quantity';
  const functionPrototype = { returnType: type, params: [{ name: paramName, type }],
    dwarfRetX0: { address: String(opts.addr), paramName, type } };
  return { model, opts, functionPrototype };
}

async function wrapNativeEngine(t, overrides) {
  const { getHexEngineExports, resetHexEngineForTest } = await import('../../js/core/hex-engine-wasm.js');
  resetHexEngineForTest();
  t.after(resetHexEngineForTest);
  const Native = WebAssembly.Instance;
  try {
    WebAssembly.Instance = function(module, imports) {
      const ex = new Native(module, imports).exports;
      return { exports: { ...ex, ...overrides(ex) } };
    };
    assert.ok(getHexEngineExports());
  } finally { WebAssembly.Instance = Native; }
}

const loadArray = { words: [0x12000c08, 0xd503201f, 0x10080e29, 0xb8685928, 0x0b080500, 0xd65f03c0],
  baseAddr: 0x21019cn, funcName: 'get_arr', globalDataDisplay: true };

test('#10195 native type binding follows the request even for a synthesized overlay', () => {
  const { model, opts, functionPrototype } = witnessedReturnFixture();
  resetAllTelemetry();
  const identity = decompile(model, { ...opts, autoWasm: true, functionPrototype, preserveRegisterLevel: true });
  assert.match(identity.pseudocode, /return quantity;/);
  assert.equal(getWasmCallCounts().user_context_types, 1);
  for (const autoWasm of [true, false]) {
    resetAllTelemetry();
    const result = wasmDecompileArm64Function({ autoWasm, words: [0xb9401000, 0xd65f03c0],
      baseAddr: opts.addr, funcName: 'health', userOverlayOpts: { notes: {
        types: new Map([[`${opts.addr}:a1`, 'Player *']]),
        structs: [{ name: 'Player', fields: [{ name: 'hp', offset: 16, type: 'int32_t' }] }],
      } } });
    assert.match(result.pseudocode, /a1->hp/);
    assert.equal(getWasmCallCounts().user_context_types, 1);
  }
});

test('#10195 a current ARM64 emitter cannot silently switch global analysis to JS', async t => {
  let reject = 0;
  await wrapNativeEngine(t, ex => ({
    hex_engine_decompile_get_emitter_id() {
      return reject === 'emitter' ? -1 : reject === 'legacy' ? 0 : ex.hex_engine_decompile_get_emitter_id();
    },
    hex_ida_cleanup(...args) {
      if (args[4] === reject && reject !== 24) return -1;
      if (reject === 'edited' && args[4] === 24 && args[3] !== 0xffffffff) return -1;
      const count = ex.hex_ida_cleanup(...args);
      if (args[4] === 24 && reject === 24) new Uint32Array(ex.memory.buffer, args[0], 3)[2] &= ~4;
      return count;
    },
  }));
  const args = loadArray;
  let callbacks = 0;
  const symbolFor = addr => { if (addr === 0x220368n) ++callbacks; return 'items'; };
  assert.match(wasmDecompileArm64Function({ ...args, symbolFor }).pseudocode, /\bitems\b/);
  reject = 'edited';
  assert.equal(wasmDecompileArm64Function({ ...args, symbolFor }), null);
  callbacks = 0;
  reject = 'legacy';
  assert.equal(wasmDecompileArm64Function({ ...args, autoWasm: true, symbolFor }), null);
  reject = 'emitter';
  assert.equal(wasmDecompileArm64Function({ ...args, autoWasm: true, symbolFor }), null);
  reject = 24;
  assert.equal(wasmDecompileArm64Function({ ...args, autoWasm: true, symbolFor }), null);
  reject = 25;
  assert.throws(() => wasmDecompileArm64Function({ ...args, symbolFor }),
    { code: 'AUTO_WASM_REQUIRED', domain: 'ida_unk_globals' });
  reject = 26;
  assert.throws(() => wasmDecompileArm64Function({ ...args, globalDataDisplay: false,
    sections: [{ name: '.data', address: 0x220368n, size: 64 }],
    readBytes(_, n) { ++callbacks; return new Uint8Array(n); },
  }), { code: 'AUTO_WASM_REQUIRED', domain: 'ida_unk_extents' });
  assert.equal(callbacks, 0);
});

test('#10195 reuse resident global text before an ARM64 symbol resolver reenters', t => {
  const args = { ...loadArray, autoWasm: true };
  const plain = wasmDecompileArm64Function(args);
  const encode = TextEncoder.prototype.encodeInto;
  let uploads = 0;
  t.mock.method(TextEncoder.prototype, 'encodeInto', function(source, out) {
    if (source === plain.pseudocode) ++uploads;
    return encode.call(this, source, out);
  });
  const renamed = wasmDecompileArm64Function({ ...args, symbolFor(addr) {
    if (addr !== 0x220368n) return null;
    wasmDecompileArm64Function({ ...args, words: [0x11000400, 0xd65f03c0] });
    return 'items';
  } });
  assert.equal(renamed.pseudocode, plain.pseudocode.replace(/\bunk_220368\b/g, 'items'));
  assert.deepEqual(renamed.sourceMap, plain.sourceMap);
  assert.equal(uploads, 1);
  const cancelled = new DOMException('cancel lookup', 'AbortError');
  assert.throws(() => wasmDecompileArm64Function({ ...args, symbolFor() { throw cancelled; } }), cancelled);
  const required = Object.assign(new Error('nested lookup failed'), { code: 'AUTO_WASM_REQUIRED' });
  assert.throws(() => wasmDecompileArm64Function({ ...args, symbolFor() { throw required; } }), required);
  assert.equal(uploads, 1);
});

test('#10195 rejected DWARF parameter bindings cannot become an untyped RET X0', async t => {
  const { model, opts, functionPrototype } = witnessedReturnFixture();
  let scalar = 0, batches = 0, emitted = 0;
  await wrapNativeEngine(t, ex => ({
    hex_engine_user_ctx_add_var_type(...args) { ++scalar; return ex.hex_engine_user_ctx_add_var_type(...args); },
    hex_engine_user_ctx_bind_var_struct() { ++batches; return 1; },
    hex_engine_decompile_arm64(...args) { ++emitted; return ex.hex_engine_decompile_arm64(...args); },
  }));
  assert.throws(() => decompile(model, { ...opts, functionPrototype, autoWasm: true }),
    { code: 'AUTO_WASM_REQUIRED', domain: 'user_context' });
  assert.deepEqual([scalar, batches, emitted], [0, 1, 0]);
  assert.match(decompile(model, { ...opts, functionPrototype }).pseudocode, /return quantity;/);
  assert.deepEqual([scalar, batches, emitted], [1, 2, 1]);
});

test('#10195 automatic code breaks borrow extracted words and preserve explicit scratch inputs', async t => {
  const { arm64CodeBreaks } = await import('../../js/decompile.js');
  const { getHexEngineExports } = await import('../../js/core/hex-engine-wasm.js');
  const ex = getHexEngineExports();
  const words = Uint32Array.of(0x11000400, 0xd65f03c0);
  const from = Uint32Array.from;
  let copies = 0;
  t.mock.method(Uint32Array, 'from', function(input, ...args) {
    if (input === words) ++copies;
    return from.call(this, input, ...args);
  });
  assert.deepEqual(arm64CodeBreaks(words, 0x1000n, { autoWasm: true }), [0x1004n]);
  assert.equal(copies, 0);
  const ptr = ex.hex_engine_scratch_alloc(words.byteLength);
  assert.ok(ptr);
  const scratchWords = new Uint32Array(ex.memory.buffer, ptr, words.length);
  scratchWords.set(words);
  assert.deepEqual(arm64CodeBreaks(scratchWords, 0x1000n, { autoWasm: true }), [0x1004n]);
});

test('#10195 direct-call resolution may reenter before the caller takes scratch and installs names', () => {
  const args = { autoWasm: true, words: [0x11000400, 0x94000003, 0xd65f03c0],
    baseAddr: 0x1000n, funcName: 'outer',
    userOverlayOpts: { notes: { vars: new Map([['4096:a1', 'value']]) } } };
  const plain = wasmDecompileArm64Function({ ...args, symbolFor: () => 'callee' });
  assert.match(plain.pseudocode, /return callee\(\(uint32_t\)value \+ 1\);/);
  const targets = [];
  let nested;
  const result = wasmDecompileArm64Function({ ...args, symbolFor(addr) {
    targets.push(addr);
    nested = wasmDecompileArm64Function({ autoWasm: true, words: [0x11000400, 0xd65f03c0],
      baseAddr: 0x4000n, funcName: 'nested', userOverlayOpts: { notes: { vars: new Map([['16384:a1', 'other']]) } } });
    return 'callee';
  } });
  assert.match(nested.pseudocode, /return \(uint32_t\)other \+ 1;/);
  assert.deepEqual(targets, [0x1010n]);
  assert.deepEqual(result, plain);

  const renamed = wasmDecompileArm64Function({ ...args, symbolFor(addr) { targets.push(addr); },
    userOverlayOpts: { notes: { names: new Map([['0x1010', 'overridden']]) } } });
  assert.match(renamed.pseudocode, /return overridden\(/);
  assert.deepEqual(targets, [0x1010n]);
});

test('#10195 direct-call resolution propagates cancellation and unavailable-engine failures', () => {
  const args = { autoWasm: true, words: [0x11000400, 0x94000003, 0xd65f03c0],
    baseAddr: 0x1000n, funcName: 'outer' };
  const cancelled = new DOMException('cancel direct lookup', 'AbortError');
  const required = Object.assign(new Error('nested resolution failed'), { code: 'AUTO_WASM_REQUIRED' });
  for (const error of [cancelled, required]) {
    assert.throws(() => wasmDecompileArm64Function({ ...args, symbolFor() { throw error; } }), e => e === error);
  }
  const unresolved = wasmDecompileArm64Function(args);
  assert.deepEqual(wasmDecompileArm64Function({ ...args, symbolFor() { throw new Error('no symbol'); } }), unresolved);
});

test('#10195 automatic failures distinguish rejected user context from rejected output', async t => {
  let rejectContext = true;
  await wrapNativeEngine(t, ex => ({
    hex_engine_user_ctx_bind_var_struct(...args) {
      return rejectContext ? 1 : ex.hex_engine_user_ctx_bind_var_struct(...args);
    },
    hex_ida_cleanup(...args) {
      return !rejectContext && args[4] === 24 ? -1 : ex.hex_ida_cleanup(...args);
    },
  }));
  const arm = witnessedReturnFixture();
  const x86 = makeX86_64Fixture([{ mn: 'ret', ops: '', rawBytes: [0xc3] }],
    { baseAddr: 0x401000n, name: 'sub_401000' });
  for (const { model, opts } of [arm, x86]) {
    const notes = { types: new Map([[`${opts.addr}:a1`, 'int32_t']]) };
    assert.throws(() => decompile(model, { ...opts, notes, autoWasm: true }),
      { code: 'AUTO_WASM_REQUIRED', domain: 'user_context' });
  }
  rejectContext = false;
  assert.throws(() => decompile(arm.model, { ...arm.opts, functionPrototype: arm.functionPrototype, autoWasm: true }),
    { code: 'AUTO_WASM_REQUIRED', domain: 'decompile' });
});

test('#10195 automatic code breaks reject an unwritten native mask', async t => {
  const { arm64CodeBreaks } = await import('../../js/decompile.js');
  await wrapNativeEngine(t, ex => ({
    hex_auto_structure(...args) { return args[2] === 19 ? 0 : ex.hex_auto_structure(...args); },
  }));
  for (const words of [Uint32Array.of(0x11000400, 0xd65f03c0), Uint32Array.of(0)]) {
    assert.throws(() => arm64CodeBreaks(words, 0x1000n, { autoWasm: true }),
      { code: 'AUTO_WASM_REQUIRED', domain: 'code_breaks' });
  }
});

test('#10195 rejected manual overlays leave direct calls available to a nested resolver', () => {
  const targets = [];
  const result = wasmDecompileArm64Function({
    words: [0x11000400, 0x94000003, 0xd65f03c0], baseAddr: 0x1000n, funcName: 'outer',
    userOverlayOpts: { notes: { names: new Map([['0x1010', 'overridden']]), vars: { a1: 'val' } } },
    symbolFor(addr) {
      targets.push(addr);
      wasmDecompileArm64Function({ words: [0x11000400, 0xd65f03c0], baseAddr: 0x4000n, funcName: 'nested' });
      return 'callee';
    },
  });
  assert.equal(result.userContextApplied, false);
  assert.deepEqual(targets, [0x1010n]);
  assert.match(result.pseudocode, /return callee\(\(uint32_t\)a1 \+ 1\);/);
});

test('#10195 a deferred manual name uses the first eligible call to the same target', () => {
  let calls = 0;
  const args = {
    words: [0x11000400, 0x94000007, 0x11000400, 0x94000005, 0xd65f03c0],
    baseAddr: 0x1000n, funcName: 'outer',
    userOverlayOpts: { notes: { names: new Map([['0x1020', 'overridden']]), vars: { a1: 'val' } } },
  };
  const result = wasmDecompileArm64Function({ ...args, symbolFor() { return ++calls === 1 ? null : 'callee'; } });
  assert.equal(calls, 2);
  assert.match(result.pseudocode, /\bcallee\(/);
  assert.doesNotMatch(result.pseudocode, /\ba[23]\b/);
  const cancelled = new DOMException('cancel', 'AbortError');
  assert.throws(() => wasmDecompileArm64Function({ ...args, symbolFor() { throw cancelled; } }), e => e === cancelled);
});

test('REG-ARM64-TINY-DISPLAY: ORR and MOVN use native display with no JS conversion', () => {
  for (const [mn, ops, word, expected] of [
    ['orr', 'x0, x0, x1', 0xaa010000, /return a1 \| a2;/],
    ['orr', 'w0, w0, w1', 0x2a010000, /uint32_t sub_10000\(uint64_t a1, uint64_t a2\)[^]*return a1 \| a2;/],
    ['orr', 'x0, xzr, #0xff', 0xb2401fe0, /return (?:255|0xff);/i],
    ['orr', 'x0, x0, x1, lsr #1', 0xaa410400, /return a1 \| \(a2 >> 1\);/],
    ['orr', 'x0, x0, #255', 0xb2401c00, /return a1 \| 255;/],
    ['movn', 'w0, #0x1234, lsl #16', 0x12a24680, /uint32_t sub_10000\(void\)[^]*return 0xEDCBFFFF;/],
    ['movn', 'x0, #0x1234, lsl #16', 0x92a24680, /return 0xFFFFFFFFEDCBFFFF;/],
    ['movn', 'w0, #0', 0x12800000, /uint32_t sub_10000\(void\)[^]*return 0xFFFFFFFF;/],
    ['movn', 'x0, #0', 0x92800000, /return 0xFFFFFFFFFFFFFFFF;/],
  ]) {
    const { model, opts } = makeArm64Fixture([{mn, ops, word}, {mn:'ret', word:0xd65f03c0}]);
    resetAllTelemetry();
    const result = decompile(model, {...opts, globalDataDisplay:true, allowGeneralObjcWasm:true, autoWasm:true});
    assertWasmAttributed(result, ops);
    assert.equal(result.partial, false);
    assert.match(result.pseudocode, expected);
  }
});

test('REG-ARM64-TINY-DISPLAY: native decoder rejects reserved shifts and logical immediates', () => {
  for (const word of [0x12c24680, 0x2a018000, 0xb27ffc00]) {
    const { model, opts } = makeArm64Fixture([{mn:'unknown', word}, {mn:'ret', word:0xd65f03c0}]);
    resetAllTelemetry();
    assert.throws(() => decompile(model, {...opts, globalDataDisplay:true, allowGeneralObjcWasm:true, autoWasm:true}),
      {code:'AUTO_WASM_REQUIRED', domain:'decompile'});
    assert.equal(getFallbackCounts()['decompile_result:js'] ?? 0, 0);
  }
});

for (const arch of ['arm64', 'arm64e', 'arm64_32', 'aarch64']) {
  test(`REG-ARM64-PREFIX: a capped ${arch} model cannot certify a complete function`, () => {
    const {model,opts} = makeArm64Fixture([{mn:'nop',word:0xd503201f}], {arch});
    const out = decompile({...model,truncated:true},{...opts,globalDataDisplay:true,autoWasm:true});
    assert.equal(out.partial,true);
    assert.equal(out.completeness,'partial');
    assert.ok(out.warnings.includes('truncated-input'));
  });
}

test('REG-CALLEE-DISPLAY-MAP: linked ARM64 text supplies a forwarded X1 across callee branches', () => {
  const base = 0x100004000n;
  const words = [0xa9bf7bfd, 0xd28000e0, 0x9400003e, 0xa8c17bfd, 0xd65f03c0];
  const fileBytes = new Uint8Array(1024);
  const code = new Uint32Array(fileBytes.buffer);
  code.set([0xfeedfacf, 0x0100000c, 0, 2]); // Mach-O ARM64, MH_EXECUTE
  code.set(words, 64);
  // add x0,x0,x1; cbz x0,done; add x0,x0,#1; done: ret
  code.set([0x8b010000, 0xb4000040, 0x91000400, 0xd65f03c0], 128);
  const section = { name: '__TEXT,__text', vmAddr: base, fileOffset: 256, size: 768, exec: true };
  let reads = 0;
  const run = (sections, extra = {}) => wasmDecompileArm64Function({
    words, baseAddr: base, funcName: 'wrapper', fileBytes, sections,
    autoWasm: true, engineOnly: true, globalDataDisplay: true, allowGeneralObjcWasm: true,
    readBytes() { reads++; return fileBytes.subarray(512, 768); }, ...extra,
  });
  const linked = run([section]);
  assert.match(linked.pseudocode, /sub_100004100\(7, a2\)/);
  assert.ok(!linked.lossReasons.includes('unknown-call-arguments'));
  assert.equal(reads, 0);
  const noProof = result => assert.match(result.pseudocode, /sub_100004100\(7\)/);
  noProof(run([{ ...section, exec: false }]));
  noProof(run([{ ...section, write: true }]));
  noProof(run([{ ...section, nreloc: 1 }]));
  code[65] = 0xd2800100; // Stale file, the caller sets X0 to 8 instead of 7.
  noProof(run([section]));
  code[65] = words[1];
  noProof(run([section], { symbolFor() { code[65] = 0xd2800100; return ''; } }));
  code[65] = words[1];
  noProof(run([section, { ...section, fileOffset: 0 }]));
  noProof(run([{ ...section, size: 264 }]));
  noProof(run([section], { globalDataDisplay: false }));
  code[3] = 1; // MH_OBJECT may have an unresolved branch relocation.
  noProof(run([section]));
  code[3] = 2;
  noProof(run([])); // A raw callback alone cannot establish the image mapping.
  assert.equal(reads, 1);
});

test('REG-SSA-MAPPED-LAYOUT: linked ELF forwards the storage type of an unnamed ARM64 leaf', () => {
  const base = 0x400100n;
  const words = [0xa9bf7bfd, 0x9400003f, 0xa8c17bfd, 0xd65f03c0];
  const file = new Uint8Array(1024);
  const code = new Uint32Array(file.buffer);
  const header = new DataView(file.buffer);
  file.set([0x7f, 0x45, 0x4c, 0x46, 2, 1, 1]);
  header.setUint16(16, 2, true);
  header.setUint16(18, 183, true);
  header.setUint32(20, 1, true);
  header.setBigUint64(32, 64n, true);
  header.setBigUint64(40, 768n, true);
  header.setUint16(52, 64, true);
  header.setUint16(54, 56, true);
  header.setUint16(56, 1, true);
  header.setUint16(58, 64, true);
  header.setUint16(60, 2, true);
  code.set([1, 5], 16); // PT_LOAD, read + execute
  header.setBigUint64(80, 0x400000n, true);
  header.setBigUint64(96, 1024n, true);
  header.setBigUint64(104, 1024n, true);
  code.set([0, 1, 6], 208); // SHT_PROGBITS, SHF_ALLOC | SHF_EXECINSTR
  header.setBigUint64(848, base, true);
  header.setBigUint64(856, 256n, true);
  header.setBigUint64(864, 512n, true);
  code.set(words, 64);
  code.set([0xa9400801, 0x8b020021, 0xa9410c02, 0x8b020021, 0xf9401002, 0x8b030020,
    0x8b020000, 0xd65f03c0], 128);
  const run = (baseAddr = base) => wasmDecompileArm64Function({
    words, baseAddr, funcName: 'wrapper', fileBytes: file.slice(),
    autoWasm: true, engineOnly: true, globalDataDisplay: true, allowGeneralObjcWasm: true,
  }).pseudocode;
  assert.match(run(), /wrapper\(uint64_t\* a1/);
  const unproven = () => assert.doesNotMatch(run(), /wrapper\(uint64_t\* a1/);
  code[17] = 7; // writable segment
  unproven();
  code[17] = 5;
  code[210] = 7; // writable section
  unproven();
  code[210] = 6;
  header.setBigUint64(96, 512n, true); // callee is in the zero-fill tail
  unproven();
  header.setBigUint64(96, 1024n, true);
  header.setBigUint64(856, 252n, true); // section and loader offsets disagree
  unproven();
  header.setBigUint64(856, 256n, true);
  header.setUint16(56, 2, true);
  code.set([1, 5], 30); // second PT_LOAD aliases only the callee
  header.setBigUint64(128, 512n, true);
  header.setBigUint64(136, base + 256n, true);
  header.setBigUint64(152, 32n, true);
  header.setBigUint64(160, 32n, true);
  unproven();
  code.fill(0, 30, 44);
  header.setUint16(56, 1, true);
  code[64] = 0xd503201f; // caller in a different image
  unproven();
  code[64] = words[0];
  header.setUint16(16, 1, true); // unlinked BL
  unproven();
  header.setUint16(16, 3, true); // linked PIE
  assert.match(run(), /wrapper\(uint64_t\* a1/);
  code[135] = 0xd503201f; // no RET
  unproven();
  code[135] = 0xd65f03c0;
  // REG-ELF-PIE-SYMTAB: a large non-loaded table at sh_addr 0 is
  // not a runtime alias of the low text addresses in a linked PIE.
  header.setBigUint64(80, 0n, true);
  header.setBigUint64(848, 256n, true);
  header.setUint16(60, 3, true);
  code[225] = 3; // SHT_STRTAB
  header.setBigUint64(928, 640n, true);
  assert.match(run(256n), /wrapper\(uint64_t\* a1/);
  code[226] = 2; // SHF_ALLOC makes the overlap real
  assert.doesNotMatch(run(256n), /wrapper\(uint64_t\* a1/);
});

test('REG-CALLEE-DISPLAY-RANGES: a distant branch must also preserve the forwarded X1 proof', () => {
  const base = 0x100004000n;
  const words = [0xa9bf7bfd, 0xd28000e0, 0x9400003e, 0xa8c17bfd, 0xd65f03c0];
  const fileBytes = new Uint8Array(4100).subarray(4);
  const code = new Uint32Array(fileBytes.buffer, fileBytes.byteOffset);
  code.set([0xfeedfacf, 0x0100000c, 0, 2]);
  code.set(words, 64);
  const run = (size = 3840) => wasmDecompileArm64Function({
    words, baseAddr: base, funcName: 'wrapper', fileBytes,
    sections: [{ name: '__TEXT,__text', vmAddr: base, fileOffset: 256, size, exec: true }],
    autoWasm: true, engineOnly: true, globalDataDisplay: true, allowGeneralObjcWasm: true,
  });
  for (const distance of [80, 512]) {
    // add x0,x0,x1; cbz x0,far; ret; ...; far: ret
    const far = 129 + distance;
    code.set([0x8b010000, 0xb4000000 | (distance << 5), 0xd65f03c0], 128);
    code[far] = 0xd65f03c0;
    const mapped = run();
    assert.match(mapped.pseudocode, /sub_100004100\(7, a2\)/);
    assert.ok(!mapped.lossReasons.includes('unknown-call-arguments'));
    assert.match(run((far - 64) * 4).pseudocode, /sub_100004100\(7\)/);
    // A reachable load above entry SP invalidates the register-only proof.
    code.set([0xf94003e0, 0xd65f03c0], far);
    const spLoad = run();
    assert.match(spLoad.pseudocode, /sub_100004100\(7\)/);
    assert.ok(spLoad.lossReasons.includes('unknown-call-arguments'));
  }
});

// REG-MACHO-DELETE-BIND. One linked ARM64 text page, a constant data
// page and a link-edit page. Offsets in this image are relative to __TEXT.
function deleteImportFixture({print = null, weak = false, stripped = false, local = null, selector = false, forward = false, sends = 0, jump = false} = {}) {
  const base = 0x100000000n;
  const fileBytes = new Uint8Array(selector ? 0x10000 : 0xc000);
  const view = new DataView(fileBytes.buffer);
  const u16 = (p, n) => view.setUint16(p, n, true);
  const u32 = (p, n) => view.setUint32(p, n, true);
  const u64 = (p, n) => view.setBigUint64(p, BigInt(n), true);
  const ascii = (p, s) => fileBytes.set(Buffer.from(s + '\0'), p);
  const put = (p, values) => values.forEach((v, i) => u32(p + 4 * i, v));
  const sections = [];
  let cmd = 32;
  function segment(name, offset, prot, entries, flags = 0) {
    const size = 72 + 80 * entries.length;
    put(cmd, [0x19, size]); // LC_SEGMENT_64
    ascii(cmd + 8, name);
    u64(cmd + 24, base + BigInt(offset));
    u64(cmd + 32, 0x4000);
    u64(cmd + 40, offset);
    u64(cmd + 48, 0x4000);
    put(cmd + 56, [prot, prot, entries.length, flags]);
    let p = cmd + 72;
    for (const [section, fileOffset, length, attr, stride = 0] of entries) {
      const vmAddr = base + BigInt(fileOffset);
      ascii(p, section);
      ascii(p + 16, name);
      u64(p + 32, vmAddr);
      u64(p + 40, length);
      put(p + 48, [fileOffset, prot === 5 ? 2 : 3, 0, 0, attr, 0, stride]);
      sections.push({name:name + ',' + section, vmAddr, fileOffset, size:length, exec:prot === 5});
      p += 80;
    }
    cmd += size;
  }
  const textSize = print ? 4 * print.words.length : sends ? (sends + 3) * 4 :
    local ? Math.max(0x200, 0x100 + 4 * local.length) : forward ? 36 : 8;
  const namesAt = sends ? 0x3600 : 0x2400;
  const stubHeader = cmd + 72 + 80;
  segment('__TEXT', 0, 5, [
    ['__text', 0x1000, textSize, 0x80000400],
    ['__stubs', 0x2000, 12, 0x80000408, 12],
    ...(print ? [['__const', 0x2300, 16, 0], ['__cstring', 0x2400, 96, 2]] : []),
    ...(selector ? [['__objc_stubs', 0x2200, 32 * (sends || 1), 0x80000400],
      ['__objc_methname', namesAt, 10, 2]] : []),
  ]);
  const gotHeader = cmd + 72;
  segment('__DATA_CONST', 0x4000, 3, [['__got', 0x4100, 16, 6]], 0x10);
  u32(gotHeader + 68, 1); // reserved1, first indirect symbol index for __got
  if (selector) segment('__DATA', 0x8000, 3, [['__objc_selrefs', 0x8100, 8, 0x10000005]]);
  const fixups = selector ? 0xc000 : 0x8000;
  segment('__LINKEDIT', fixups, 1, []);
  const dylib = cmd + 24;
  put(cmd, [0xc, 56, 24]); // LC_LOAD_DYLIB, ordinal 1
  ascii(dylib, '/usr/lib/libc++.1.dylib');
  cmd += 56;
  put(cmd, [0x80000034, 16, fixups, 144]); // LC_DYLD_CHAINED_FIXUPS
  cmd += 16;
  const symtab = cmd, dysymtab = cmd + 24;
  const nlist = 0x8100, strings = 0x8140, indirect = 0x8180;
  if (weak) {
    put(cmd, [2, 24, nlist, 1, strings, 32]); // LC_SYMTAB
    cmd += 24;
    put(cmd, [0xb, 80, 0, 0, 0, 0, 0, 1]); // LC_DYSYMTAB, one undefined symbol
    put(cmd + 56, [indirect, 3]);
    cmd += 80;
    put(nlist, [1, 0x01000001]); // N_UNDF | N_EXT, library ordinal 1
    if (!stripped) ascii(strings + 1, '__ZdlPv');
    put(indirect, [0, 0x80000000, 0]); // stub, local GOT entry, imported GOT entry
  }
  put(0, [0xfeedfacf, 0x0100000c, 0, 2, weak ? 7 : selector ? 6 : 5, cmd - 32, 0xa18085]); // MH_EXECUTE, MH_TWOLEVEL

  // Optional local BL precedes the B to the imported delete stub.
  const words = local ? [0xa9bf7bfd, 0x9400003f, 0xa8c17bfd, 0x140003fd]
    : [0xf9400400, 0x140003ff]; // LDR X0, [X0,#8] then B stub
  if (local) put(0x1100, local);
  put(0x1000, words);
  put(0x2000, [0xd0000010, 0xf9408610, 0xd61f0200]); // ADRP X16, GOT page / LDR X16,[X16,#0x108] / BR X16
  put(fixups, [0, 32, 80, 84, 1, 1, 0]);
  put(fixups + 32, [3, 0, 16, 0]); // segment 1 has chained fixups
  const start = fixups + 48;
  u32(start, 24);
  u16(start + 4, 0x4000);
  u16(start + 6, 6); // DYLD_CHAINED_PTR_64_OFFSET
  u64(start + 8, 0x4000);
  u16(start + 20, 1);
  u16(start + 22, 0x100);
  u64(0x4100, (2n << 51n) | 0x1000n); // next = 2 four-byte strides
  u64(0x4108, 1n << 63n); // bind to import 0
  u32(fixups + 80, (1 << 9) | (weak ? 0xfd : 1)); // symbol pool offset 1, weak lookup or library ordinal 1
  ascii(fixups + 85, '__ZdlPv');
  if (print) {
    ascii(dylib, '/usr/lib/libSystem.B.dylib');
    ascii(fixups + 85, '_printf');
    ascii(0x2400, print.format);
    u32(0x2300, print.entry);
    words.splice(0, words.length, ...print.words);
    put(0x1000, words);
  }
  if (selector) {
    ascii(dylib, '/usr/lib/libobjc.A.dylib');
    if (forward) {
      // Fixture 733. Save self, BL with untouched X2, then return self.
      words.splice(0, 2, 0xa9be4ff4, 0xa9017bfd, 0x910043fd, 0xaa0003f3,
        0x9400047c, 0xaa1303e0, 0xa9417bfd, 0xa8c24ff4, 0xd65f03c0);
    } else words[1] = 0x1400047f; // B __objc_stubs
    put(0x1000, words);
    put(0x2200, [0xd0000021, 0xf9408021, 0xd0000010, 0xf9408610, 0xd61f0200]);
    if (sends) {
      // REG-MACHO-LARGE-CALLER: each stub supplies the same selector at
      // a distinct address. The last X1 and X16 pair may be on a new page.
      words.splice(0, 2, 0xa9bf7bfd);
      for (let j = 0; j < sends; ++j) {
        const at = 0x2200 + j * 32;
        words.push(0x94000000 | ((at - 0x1000) / 4 - words.length));
        put(at, [at < 0x3000 ? 0xd0000021 : 0xb0000021, 0xf9408021,
          at < 0x3000 ? 0xd0000010 : 0xb0000010, 0xf9408610, 0xd61f0200]);
      }
      words.push(0xa8c17bfd, jump ? 0xd61f0200 : 0xd65f03c0);
      put(0x1000, words);
    }
    ascii(namesAt, forward ? 'setItem:' : 'itemCount');
    u64(0x8100, namesAt);
    fileBytes.fill(0, fixups, fixups + 144);
    put(fixups, [0, 32, 108, 112, 1, 1, 0]);
    put(fixups + 32, [4, 0, 24, 48, 0]);
    for (const [pos, off] of [[56, 0x4000], [80, 0x8000]]) {
      put(fixups + pos, [24, 0x64000, off, 0, 0, 0x1000001]);
    }
    u32(fixups + 108, 513);
    ascii(fixups + 113, '_objc_msgSend');
  }
  const run = extra => wasmDecompileArm64Function({
    words, baseAddr:base + 0x1000n, funcName:'dispose', fileBytes, sections,
    autoWasm:true, engineOnly:true, globalDataDisplay:true, allowGeneralObjcWasm:true, ...extra,
  });
  return {run, u16, u32, u64, ascii, dylib, fixups, start, stubHeader, gotHeader, symtab, dysymtab, nlist, strings, indirect};
}

// #10308: explicit call-value snapshot emission may wrap the original
// may_alias 64-bit load in a same-type C compound literal. Require exactly
// one matching callee and the original width/address in either spelling,
// and verify the unmodified C at -O0/-O2 with independent boundary values
// and an intentionally incorrect expected value.
function linkedWordCallPattern(name, pointer = false) {
  const load = String.raw`\(\*\(__hex_alias_u64\*\)&a1\[1\]\)`;
  const word = String.raw`(?:${load}|\(\(uint64_t\)\{${load}\}\))`;
  const arg = pointer ? String.raw`\(void\*\)${word}` : word;
  return new RegExp(String.raw`^[ \t]+${name}\(${arg}\);$`,'m');
}

function assertLinkedWordCall(source, name, pointer = false) {
  // One matching statement does not excuse another call to the same callee.
  assert.equal([...source.matchAll(new RegExp(String.raw`^[ \t]+${name}\(`,'gm'))].length,1,source);
  const sig = /^void dispose\(uint64_t\* a1(, uint64_t a2)?\)$/m.exec(source);
  assert.ok(sig,source);
  const callback = pointer ? `void ${name}(void *p){seen=(uintptr_t)p;count++;}`
    : `uint64_t ${name}(uint64_t p){seen=p;count++;return 19;}`;
  const values = pointer ? '{0,(uintptr_t)&first,(uintptr_t)&last}' : '{0,1,UINT64_MAX,UINT64_C(0x87654321abcdef12)}';
  assertFixtureC(source,`
static uint64_t seen;
static int count;
${callback}
int main(int argc,char **argv){
  (void)argv;
  static int first,last;
  uint64_t values[]=${values};
  uint64_t words[2]={23,0};
  for (size_t j=0;j<sizeof(values)/sizeof(values[0]);++j) {
    words[1]=values[j];count=0;
    dispose(words${sig[1]?',0':''});
    if(count!=1 || seen!=(values[j]^(argc>1)) || words[0]!=23 || words[1]!=values[j])return 1;
  }
  return 0;
}`,'linked 64-bit call operand '+name);
}

test('REG-MACHO-DELETE-BIND: the linked stub proves operator delete without a symbol callback', () => {
  for (const options of [{}, {weak:true}, {weak:true, stripped:true}]) {
    const result = deleteImportFixture(options).run();
    assert.equal(result.partial, false, JSON.stringify(options));
    assert.equal(result.completeness, 'complete');
    assert.equal(result.lossFlags, 0);
    assert.deepEqual(result.lossReasons, []);
    assert.match(result.pseudocode, /extern void __ZdlPv\(void\*\);/);
    assert.match(result.pseudocode, /void dispose\(uint64_t\* a1\)/);
    // REG-WORD-ALIAS. Require the exact typed load and the matching file-scope contract.
    assert.equal(result.pseudocode.split('typedef uint64_t __attribute__((aligned(1), may_alias)) __hex_alias_u64;').length, 2);
    assert.match(result.pseudocode, linkedWordCallPattern('__ZdlPv', true));
    assertLinkedWordCall(result.pseudocode, '__ZdlPv', true);
  }
});

// REG-DISPLAY-VWT-IDENTITY: ordinary C container_of and a callback table
// have no Swift runtime identity. Clang 18 -O2 -fno-optimize-sibling-calls:
// typedef void (*Callback)(long,const unsigned long*,long);
// struct Ops { Callback reserved, apply; };
// struct Numeric { const struct Ops *ops; unsigned long value; };
// numeric(a,value,b): container_of(value)->ops->apply(a,value,b).
test('REG-DISPLAY-VWT-IDENTITY: ordinary numeric callback stays an uncertain indirect call', () => {
  const words = [0xa9bf7bfd, 0x910003fd, 0xf85f8028, 0xf9400508,
    0xd63f0100, 0xa8c17bfd, 0xd65f03c0];
  for (const globalDataDisplay of [false, true]) {
    const result = wasmDecompileArm64Function({
      words, baseAddr:0x1000n, funcName:'numeric', autoWasm:true, engineOnly:true, globalDataDisplay,
    });
    assert.ok(result);
    assert.equal(result.partial, true);
    assert.ok(result.lossReasons.includes('unknown-call-arguments'));
    assert.doesNotMatch(result.pseudocode, /vwt_/);
    assert.match(result.pseudocode, /- 8/);
    assert.match(result.pseudocode, /\+ 8/);
  }
});

test('REG-MACHO-DISPOSE-VENEER: one mapped B preserves the disposal argument and LR', () => {
  // LDR X0,[X0,#8]; B local. The local entry branches straight to the stub.
  const words = [0xf9400400, 0x1400003f];
  function via(local) {
    const fixture = deleteImportFixture({local});
    words.forEach((w, i) => fixture.u32(0x1000 + i * 4, w));
    return fixture;
  }
  const entry = 0x140003c0;
  const f = via([entry]);
  const linked = f.run({words});
  assert.equal(linked.pseudocode.split('typedef uint64_t __attribute__((aligned(1), may_alias)) __hex_alias_u64;').length, 2);
  assert.match(linked.pseudocode, linkedWordCallPattern('__ZdlPv', true));
  assertLinkedWordCall(linked.pseudocode, '__ZdlPv', true);
  assert.equal(linked.lossFlags, 0);
  const rejected = r => assert.doesNotMatch(r.pseudocode, /__ZdlPv/);
  rejected(f.run({words, symbolFor: () => 'customDispose'}));
  for (const local of [[0x940003c0], [entry + 1], [0xaa0103e0, entry - 1]]) {
    rejected(via(local).run({words})); // BL, interior stub, transformed X0
  }
  f.u32(0x2008, 0xd61f0220); // stale stub
  rejected(f.run({words}));
});

// REG-MACHO-MIXED-CALL: idx 621, BL local; B __ZdlPv. The local
// target is not an import and must neither block nor inherit its prototype.
test('REG-MACHO-MIXED-CALL: verify the stub independently of mapped callees', () => {
  const fixture = deleteImportFixture({local:[0xd61f0200]}); // BR X16, unresolved
  const result = fixture.run();
  assert.match(result.pseudocode, /extern void __ZdlPv\(void\*\);/);
  assert.match(result.pseudocode, /sub_100001100\(/);
  assert.ok(result.lossReasons.includes('unknown-call-arguments'));
  const stale = fixture.run({symbolFor:target => target === 0x100002000n ? 'otherFunction' : null});
  assert.doesNotMatch(stale.pseudocode, /__ZdlPv/);
  assert.ok(stale.lossReasons.includes('unknown-call-arguments'));
  fixture.u32(0x2008, 0xd61f0220); // BR X17
  assert.doesNotMatch(fixture.run().pseudocode, /__ZdlPv/);
});

// REG-OBJC-STUB-X1: GULAppDelegateSwizzler retains an object, then
// calls a selector stub with a separately established method prototype.
function verifiedStubAfterRetain(read, proof = true) {
  const f = deleteImportFixture({selector:true, forward:true, sends:8});
  f.u32(0x2004, 0xf9408210); // retain stub uses GOT[0], dispatch uses GOT[1]
  f.u64(0x4100, (1n << 63n) | (2n << 51n) | 1n);
  f.u32(f.fixups + 12, 116);
  f.u32(f.fixups + 16, 2);
  f.u32(f.fixups + 112, (15 << 9) | 1);
  f.ascii(f.fixups + 117, '_objc_msgSend');
  f.ascii(f.fixups + 131, '_objc_retain');
  if (!proof) f.u64(0x8100, 0x1000n); // selector does not point into __objc_methname
  const words = Uint32Array.of(
    0xa9bf7bfd, 0x940003ff, read ? 0xf9000001 : 0xd503201f, // BL retain, STR X1,[X0] or NOP
    0xaa0003e2, 0x90000008, 0xf9408100, 0x9400047a, 0xa8c17bfd, 0xd65f03c0,
  );
  words.forEach((word, i) => f.u32(0x1000 + 4*i, word));
  const stub = new Uint8Array(Uint32Array.of(0xd0000021, 0xf9408021, 0xd0000010, 0xf9408610, 0xd61f0200).buffer);
  const target = 0x100002200n, symbol = '_objc_msgSend$setItem:';
  const classCall = {target, symbol, words, stub, returnType:'id', argCount:3};
  return f.run({words, symbolFor:a => a === target ? symbol : null,
    funcName:'-[Bag update:]', userOverlayOpts:{objcMethod:{returnType:'id', gpArgs:1, classCall}}});
}

test('REG-OBJC-STUB-X1: a typed selector stub reads its own X1 after a verified retain', () => {
  const result = verifiedStubAfterRetain(false);
  assert.deepEqual(result.lossReasons, []);
  assert.doesNotMatch(result.pseudocode, /__hex_unknown_post_call_x/);
  assert.match(result.pseudocode, /_objc_retain\(\(void\*\)self\)/);
  assert.match(result.pseudocode, /\[\w+ setItem:\w+\]/);
  assert.match(result.pseudocode, /\*\(uint64_t\*\)unk_100001100/);
  // STR X1 really reads the clobber. A label and a prototype with no
  // linked selector cannot establish which register the stub overwrites.
  for (const other of [verifiedStubAfterRetain(true), verifiedStubAfterRetain(false, false)]) {
    assert.deepEqual(other.lossReasons, ['unresolved-post-call-value']);
    assert.match(other.pseudocode, /__hex_unknown_post_call_x\(0x100001004, 1\)/);
  }
});

test('REG-MACHO-DELETE-BIND: an alias or incomplete binding cannot certify a tail call', () => {
  const {run} = deleteImportFixture();
  const named = run({userOverlayOpts:{notes:{names:new Map([['0x100002000', 'customRelease']])}}});
  assert.equal(named.pseudocode.split('typedef uint64_t __attribute__((aligned(1), may_alias)) __hex_alias_u64;').length, 2);
  assert.match(named.pseudocode, linkedWordCallPattern('customRelease'));
  assertLinkedWordCall(named.pseudocode, 'customRelease');
  assert.equal(named.partial, true);
  assert.equal(run({symbolFor:() => 'otherFunction'}).partial, true);
  for (const [reason, mutate] of [
    ['flat namespace', f => f.u32(24, 0xa18005)],
    ['stale caller bytes', f => f.u32(0x1000, 0xf9400800)],
    ['weak lookup without symbol tables', f => f.u32(f.fixups + 80, (1 << 9) | 0xfd)],
    ['different library', f => f.ascii(f.dylib, '/usr/lib/other.dylib')],
    ['wrong library ordinal', f => f.u32(f.fixups + 80, (1 << 9) | 2)],
    ['wrong import ordinal', f => f.u64(0x4108, (1n << 63n) | 1n)],
    ['binding addend', f => f.u64(0x4108, (1n << 63n) | (1n << 24n))],
    ['reserved bit', f => f.u64(0x4108, (1n << 63n) | (1n << 32n))],
    ['rebase instead of bind', f => f.u64(0x4108, 0x1000n)],
    ['unrelated symbol', f => f.ascii(f.fixups + 85, '__ZdlPvx')],
    ['not a stub section', f => f.u32(f.stubHeader + 64, 0x80000400)],
    ['not a GOT section', f => f.u32(f.gotHeader + 64, 0)],
    ['wrong branch register', f => f.u32(0x2008, 0xd61f0220)],
    ['unreachable GOT slot', f => f.u64(0x4100, 0x1000n)],
    ['no fixups on page', f => f.u16(f.start + 22, 0xffff)],
    ['chain escapes page', f => f.u64(0x4108, (1n << 63n) | (0xfffn << 51n))],
  ]) {
    const fixture = deleteImportFixture();
    mutate(fixture);
    const result = fixture.run();
    assert.equal(result.partial, true, reason);
    assert.ok(result.lossReasons.includes('unknown-call-arguments'), reason);
  }
});

test('REG-MACHO-DELETE-BIND: weak lookup requires matching indirect symbols and an undefined libc++ import', () => {
  for (const [reason, mutate] of [
    ['flat lookup ordinal', f => f.u32(f.fixups + 80, (1 << 9) | 0xfe)],
    ['local stub', f => f.u32(f.indirect, 0x80000000)],
    ['local GOT slot', f => f.u32(f.indirect + 8, 0x80000000)],
    ['distinct indirect symbols with identical names', f => {
      f.u32(f.symtab + 12, 2);
      f.u32(f.dysymtab + 28, 2);
      f.u32(f.nlist + 16, 1);
      f.u32(f.nlist + 20, 0x01000001);
      f.u32(f.indirect + 8, 1);
    }],
    ['wrong GOT start index', f => f.u32(f.gotHeader + 68, 0)],
    ['defined in image', f => f.u32(f.nlist + 4, 0x0100010f)],
    ['wrong library ordinal', f => f.u16(f.nlist + 6, 0x0200)],
    ['conflicting nlist name', f => f.ascii(f.strings + 1, '__ZdaPv')],
  ]) {
    const fixture = deleteImportFixture({weak:true});
    mutate(fixture);
    assert.equal(fixture.run().partial, true, reason);
  }
});

test('REG-MACHO-FIXED-ABI: weak lookup does not establish a libc++ guard prototype', () => {
  const f = deleteImportFixture({weak:true});
  f.ascii(f.fixups + 85, '___cxa_guard_acquire');
  f.ascii(f.strings + 1, '___cxa_guard_acquire');
  const result = f.run();
  assert.ok(result.lossReasons.includes('unknown-call-arguments'));
  assert.doesNotMatch(result.pseudocode, /___cxa_guard_acquire/);
});

// REG-DARWIN-SCALAR-IMPORTS: a five-register setsockopt call (fixture
// 4598) needs W4, even when a tail wrapper does not write it locally.
// Do not attach a Darwin signature to another dylib or a weak import.
test('REG-DARWIN-SCALAR-IMPORTS: bind socket length only with the exact libSystem import', () => {
  for (const mode of ['verified', 'wrong provider', 'weak', 'suffix']) {
    const f = deleteImportFixture();
    if (mode !== 'wrong provider') f.ascii(f.dylib, '/usr/lib/libSystem.B.dylib');
    f.ascii(f.fixups + 85, mode === 'suffix' ? '_setsockopt_extra' : '_setsockopt');
    if (mode === 'weak') f.u32(f.fixups + 80, (1 << 9) | 0x101);
    const result = f.run();
    if (mode === 'verified') {
      assert.match(result.pseudocode, /extern int32_t _setsockopt\(int32_t, int32_t, int32_t, const void\*, uint32_t\);/);
      assert.match(result.pseudocode, /return _setsockopt\([^;]*, a5\);/);
      assert.equal(result.lossFlags, 0);
    } else {
      assert.ok(result.lossReasons.includes('unknown-call-arguments'), mode);
      assert.doesNotMatch(result.pseudocode, /_setsockopt/, mode);
    }
  }
});

// REG-MACHO-SELECTOR-SLOT: X1 comes from the stub's chained selector,
// independent of X0. The selector alone cannot prove the return type.
test('REG-MACHO-SELECTOR-SLOT: both loads and both chains must agree', () => {
  const result = deleteImportFixture({selector:true}).run();
  assert.equal(result.pseudocode.split('typedef uint64_t __attribute__((aligned(1), may_alias)) __hex_alias_u64;').length, 2);
  assert.match(result.pseudocode, linkedWordCallPattern('objc_0000000100002200_itemCount'));
  assertLinkedWordCall(result.pseudocode, 'objc_0000000100002200_itemCount');
  assert.ok(result.lossReasons.includes('unknown-call-arguments'));
  const forwarded = deleteImportFixture({selector:true, forward:true}).run();
  assert.match(forwarded.pseudocode, /_setItem_\(a1, a3\);/);
  assert.doesNotMatch(forwarded.pseudocode, /__unknown_gp|setItem:/);
  assert.ok(forwarded.lossReasons.includes('unknown-call-arguments'));
  for (const mutate of [
    f => f.u32(0x2204, 0xf9408022), // load into X2
    f => f.u32(0x220c, 0xf9408210), // wrong GOT slot
    f => f.u32(0x2210, 0xd61f0020), // BR X1
    f => f.u16(f.fixups + 102, 0xffff), // unvisited selref
    f => f.u16(f.fixups + 78, 0xffff), // unvisited GOT
    f => f.u64(0x8100, (1n << 63n) | 0x2400n), // bind, not a rebase
    f => f.u64(0x8100, 0x23ff), // outside __objc_methname
    f => f.ascii(0x2400, 'itemCounts'), // NUL outside the section
    f => f.ascii(f.fixups + 113, '_objc_retain'),
    f => f.ascii(f.dylib, '/usr/lib/libc++.1.dylib'),
  ]) {
    const f = deleteImportFixture({selector:true});
    mutate(f);
    const rejected = f.run();
    assert.doesNotMatch(rejected.pseudocode, /itemCount/);
    assert.ok(rejected.partial);
  }
});

// REG-MACHO-PRINTF: STP at SP+16 is a saved frame, not a third
// conversion. A computed jump into the ADD or BL invalidates the proof.
test('REG-MACHO-PRINTF: require exact literal, slot pair and intact control flow', () => {
  function render(format, {table = false, entry = 0, bypass = false, twice = false} = {}) {
    const words = table ? [0xd100c3ff, 0xa9014ff4, 0xa9027bfd, 0x910083fd, 0xb4000260]
      : [0xd10083ff, 0xa9017bfd, 0x910043fd];
    if (table) words.push(
      0x71000c3f, 0x54000148, 0xaa0003f3, 0x2a0103e8, // CMP W1,#3 / B.HI default
      0xb0000009, 0x910c0129, 0x1000008a, 0x3868692b, // X9 = table, X10 = BR + 4
      0x8b0b094a, 0xd61f0140, 0x14000008, // ADD; BR; case 0 branches to epilogue
      0xb0000008, 0x91110108); // default path loads X8
    if (bypass) words.push(0xb4000061); // CBZ X1 into ADD
    words.push(table ? 0xa90007e8 : 0xa90007e0, 0xb0000000, 0x91100000); // STP; X0 = format
    words.push(0x94000000 | (0x400 - words.length));
    if (twice) words.push(0x94000000 | (0x400 - words.length));
    if (table) words.push(0x52800000, 0xa9427bfd, 0xa9414ff4, 0x9100c3ff, 0xd65f03c0);
    else words.push(0x52800000, 0xa9417bfd, 0x910083ff, 0xd65f03c0);
    return deleteImportFixture({print:{words, format, entry}}).run().pseudocode;
  }
  for (const [format, table] of [['%% %s %s', false], ['%s: %d', true]]) {
    const body = render(format, {table});
    assert.match(body, /_printf\(\(const char\*\)[^;]+,/);
    if (table) assert.match(body, /, \(int32_t\)/);
  }
  for (const format of ['%s %n', '%s %s %s', '%s', '%s %*d', '%s %d%', '%s %d' + 'x'.repeat(96)])
    assert.doesNotMatch(render(format), /_printf/);
  for (const options of [{bypass:true}, {twice:true}, {table:true,entry:4}, {table:true,entry:255}])
    assert.doesNotMatch(render('%s %d', options), /_printf/);
});

// REG-MACHO-LARGE-CALLER: 33 direct targets used to lose every import.
// Keep the whole plan or none, including the final selector across batches.
test('REG-MACHO-LARGE-CALLER: bounded selector batches and computed branch guard', () => {
  for (const sends of [33, 65, 128]) {
    const result = deleteImportFixture({selector:true, sends}).run();
    const names = new Set(result.pseudocode.match(/objc_[A-F0-9]{16}_itemCount/g));
    assert.equal(names.size, sends);
    assert.ok(result.lossReasons.includes('unknown-call-arguments'));
  }
  for (const options of [{sends:129}, {sends:33, jump:true}]) {
    const result = deleteImportFixture({selector:true, ...options}).run();
    assert.doesNotMatch(result.pseudocode, /_itemCount/);
    assert.ok(result.partial);
  }
});

// REG-MACHO-FP-RETRY. Fixture 4921 lost the verified retain/release
// and selector names when the engine rejected the combined D0 evidence.
// Use two libSystem binds here to exercise the same retry on a tiny image.
function twoSystemImports(local = [0xd65f03c0]) {
  const f = deleteImportFixture({local});
  f.ascii(f.dylib, '/usr/lib/libSystem.B.dylib');
  f.u64(f.stubHeader + 40, 24); // two 12-byte stubs
  f.u32(0x2004, 0xf9408210); // LDR X16,[X16,#0x100]
  f.u32(0x200c, 0xd0000010);
  f.u32(0x2010, 0xf9408610); // LDR X16,[X16,#0x108]
  f.u32(0x2014, 0xd61f0200);
  f.u64(0x4100, (1n << 63n) | (2n << 51n));
  f.u64(0x4108, (1n << 63n) | 1n);
  f.u32(f.fixups + 12, 88); // pool after two chained imports
  f.u32(f.fixups + 16, 2);
  return f;
}

// REG-MACHO-BR-IMPORTS: in fixture 4932 naming ___stack_chk_fail
// pruned 240 conditions after a computed branch. Even a verified stub
// must not change how the SSA builder identifies block terminators.
test('REG-MACHO-BR-IMPORTS: preserve fallthrough while binding fixed calls in large callers', () => {
  for (const count of [33, 129, 265, 513]) {
    const f = twoSystemImports(Array(count).fill(0xd65f03c0));
    f.ascii(f.fixups + 89, '___stack_chk_fail');
    f.u32(f.fixups + 84, (19 << 9) | 1);
    f.ascii(f.fixups + 107, '_strlen');
    const words = [
      0xaa0003f3, 0x940003ff, 0xaa1303e0, 0x94000400, // save X0, BL fail, restore X0, BL strlen
      0xf9000280, 0xd61f02a0, // STR X0,[X20], BR X21
    ];
    // Distinct calls after the BR exercise the full scan. At 513 even
    // an import in the first batch must remain untyped.
    for (let i = 2; i < count; ++i) words.push(0x94000000 | (0x800 + i - words.length));
    words.push(0xd65f03c0);
    words.forEach((w, i) => f.u32(0x1000 + 4*i, w));
    const result = f.run({words});
    assert.ok(result.lossReasons.includes('unknown-call-arguments'));
    assert.doesNotMatch(result.pseudocode, /stack_chk_fail/);
    assert.match(result.pseudocode, /sub_100002000/);
    if (count > 512) assert.doesNotMatch(result.pseudocode, /_strlen/);
    else assert.match(result.pseudocode, /extern __SIZE_TYPE__ _strlen\(const char\*\);/);
  }
});

function mixedFpImportFixture(store) {
  const f = twoSystemImports();
  f.u32(f.fixups + 84, (7 << 9) | 1);
  f.ascii(f.fixups + 89, '_atof');
  f.ascii(f.fixups + 95, '_strlen');
  const words = [
    0xa9be53f3, 0xa9017bfd, 0xaa0003f3, 0xaa0103f4, // preserve X0/X1 in X19/X20
    0x940003ff, 0xaa1303e0, 0x940003fa, store, // BL strlen, MOV X0,X19, BL atof, STR
    0xa9417bfd, 0xa8c253f3, 0xd65f03c0,
  ];
  words.forEach((w,i) => f.u32(0x1000 + 4*i, w));
  return extra => f.run({words, ...extra});
}

test('REG-MACHO-FP-RETRY: a rejected D0 result keeps unrelated imports and explicit names', () => {
  const run = mixedFpImportFixture(0x3d800280); // STR Q0,[X20] needs more than D0
  const result = run();
  assert.match(result.pseudocode, /extern __SIZE_TYPE__ _strlen\(const char\*\);/);
  assert.match(result.pseudocode, /sub_100002000/);
  assert.doesNotMatch(result.pseudocode, /_atof|sub_10000200C/);
  assert.ok(result.lossReasons.includes('unknown-call-arguments'));
  const renamed = run({symbolFor:a => a === 0x100002000n ? 'priorName' : null});
  assert.match(renamed.pseudocode, /priorName/);
  assert.doesNotMatch(renamed.pseudocode, /_atof/);
  assert.ok(renamed.lossReasons.includes('unknown-call-arguments'));
});

test('REG-MACHO-FP-RETRY: a compatible scalar use keeps both verified prototypes', () => {
  const result = mixedFpImportFixture(0xfd000280)(); // STR D0,[X20]
  assert.match(result.pseudocode, /extern double _atof\(const char\*\);/);
  assert.match(result.pseudocode, /extern __SIZE_TYPE__ _strlen\(const char\*\);/);
  assert.deepEqual(result.lossReasons, []);
});

// REG-MACHO-POST-GP: the scalar result of retain and the void result
// of release cannot define X1..X3. An actual MOV after BL can.
test('REG-MACHO-POST-GP: preserve verified imports across unknown caller-saved reads', () => {
  for (const symbol of ['_objc_retain', '_objc_release']) {
    for (const reg of [1, 2, 3]) {
      const render = (reset, linked = true) => {
        const f = deleteImportFixture({local:[0xd65f03c0]});
        if (linked) f.ascii(f.dylib, '/usr/lib/libobjc.A.dylib');
        f.ascii(f.fixups + 85, symbol);
        const words = [
          0xa9be53f3, 0xa9017bfd, 0xaa0103f3, 0x940003fd, // X19 = X1, BL stub
          reset ? (0xd2800540 | reg) : 0xd503201f, // MOV Xn,#42 or NOP
          0xf9000260 | reg, 0x52800000, 0xa9417bfd, 0xa8c253f3, 0xd65f03c0,
        ];
        words.forEach((word, i) => f.u32(0x1000 + 4*i, word));
        return f.run({words});
      };
      const read = render(false);
      assert.ok(read.pseudocode.includes(symbol + '((void*)a1)'));
      assert.ok(read.pseudocode.includes(`__hex_unknown_post_call_x(0x10000100C, ${reg})`));
      assert.deepEqual(read.lossReasons, ['unresolved-post-call-value']);
      const defined = render(true);
      assert.equal(defined.pseudocode.split('typedef uint64_t __attribute__((aligned(1), may_alias)) __hex_alias_u64;').length, 2);
      assert.match(defined.pseudocode, /\*\(__hex_alias_u64\*\)a2 = 42;/);
      assert.doesNotMatch(defined.pseudocode, /__hex_unknown_post_call_x/);
      assert.deepEqual(defined.lossReasons, []);
      const wrong = render(false, false);
      assert.ok(!wrong.pseudocode.includes(symbol));
      assert.ok(wrong.lossReasons.includes('unknown-call-arguments'));
    }
  }
});

// PR #10250, review 5089299737: missing operations must be distinct
// from an engine which examined the image and found no linked receiver.
for (const operation of ['hex_engine_macho_display_ranges', 'hex_engine_decompile_arm64_macho_display',
    'hex_engine_macho_selector_ranges', 'hex_engine_objc_class_call_refs', 'hex_engine_objc_class_call_abi']) {
  test('REG-MACHO-REQUIRED: automatic display requires ' + operation, async t => {
    await wrapNativeEngine(t, () => ({[operation]:undefined}));
    const {wasmObjcClassCallRefs, wasmObjcClassCallAbi} = await import('../../js/core/hex-engine-bridge.js');
    const run = operation === 'hex_engine_objc_class_call_refs'
      ? () => wasmObjcClassCallRefs(0x1000n, 0x2000n, new Uint32Array(3), new Uint32Array(5))
      : operation === 'hex_engine_objc_class_call_abi'
        ? () => wasmObjcClassCallAbi('item:', 'v24@0:8@16', [{selector:'item:', types:'v24@0:8@16'}])
        : deleteImportFixture().run;
    assert.throws(run, {code:'AUTO_WASM_REQUIRED', operation});
  });
}

// REG-ARM64-RENDERER-BOUNDARY. Bypassing decompile() through the older
// modules used to silently authorize a JS result even for a strict request.
for (const [entry, load] of [
  ['base', async () => (await import('../../js/decompile-base.js')).decompile],
  ['legacy', async () => (await import('../../js/decompile-legacy.js')).decompile],
  ['semantic', async () => (await import('../../js/decompile.js')).decompileSemantic],
  ['semantic-core', async () => (await import('../../js/decompiler/semantic-core.js')).decompileSemantic],
]) {
  test('REG-ARM64-RENDERER-BOUNDARY: ' + entry + ' is manual only', async () => {
    const manual = await load();
    const { model, opts } = makeArm64Fixture([
      { mn:'add', ops:'w0, w0, #1', word:0x11000400 }, { mn:'ret', word:0xd65f03c0 },
    ]);
    for (const mode of [{engineOnly:true}, {autoWasm:true}]) {
      for (const selector of [{}, {forceLegacyDecompiler:true}, {semanticIR:false}, {_engine:'js'}]) {
        assert.throws(() => manual(model, {...opts, ...mode, ...selector}),
          {code:'AUTO_WASM_REQUIRED', domain:'decompile', operation:'js_fallback'});
      }
    }
    assert.match(manual(model, {...opts, forceLegacyDecompiler:true}).lines.map(l=>l.text).join('\n'), /return/);
  });
}

test('REG-ARM64-RENDERER-BOUNDARY: interactive RET attribution uses the shared classifier', () => {
  const {model, opts} = makeArm64Fixture([{mn:'ret', word:0xd65f03c0}]);
  resetAllTelemetry();
  assert.equal(decompile(model, {...opts, engineOnly:true}).returnsImmediately, true);
  assert.equal(getWasmCallCounts().auto_tiny, 1);
  assert.equal(getFallbackCounts()['decompile_result:js'] ?? 0, 0);
});

for (const [op, domain] of [[17,'ida_lift'],[1,'ida_aliases'],[7,'ida_layouts'],[12,'ida_types']]) {
  test('REG-ARM64-RENDERER-BOUNDARY: interactive ' + domain + ' cannot retry in JS', async t => {
    const {model, opts} = makeArm64Fixture([
      { mn:'add', ops:'w0, w0, #1', word:0x11000400 }, { mn:'ret', word:0xd65f03c0 },
    ]);
    let declined = 0;
    await wrapNativeEngine(t, ex => ({
      hex_ida_cleanup(...args) {
        // Combined cleanup may retry as separate native passes on a small arena.
        if (args[4] === op || (op === 12 && args[4] === 21)) { declined++; return -1; }
        return ex.hex_ida_cleanup(...args);
      },
    }));
    resetAllTelemetry();
    assert.throws(() => decompile(model, {...opts, engineOnly:true}),
      {code:'AUTO_WASM_REQUIRED', domain, operation:'hex_ida_cleanup'});
    assert.ok(declined > 0);
    assert.equal(getFallbackCounts()['decompile_result:js'] ?? 0, 0);
    assert.equal(getWasmCallCounts().decompile_result_wasm ?? 0, 0);
    if (op === 17) {
      const manual = decompile(model, opts);
      assert.equal(manual.engine, 'wasm');
      assert.match(manual.pseudocode, /return/);
      assert.ok(manual.warnings.includes('wasm-style-skipped:native-unavailable'));
    }
  });
}

test('REG-ARM64-RENDERER-BOUNDARY: missing landing-pad operation never reports zero missing calls', async t => {
  const {model, opts} = makeArm64Fixture([
    { mn:'add', ops:'w0, w0, #1', word:0x11000400 }, { mn:'ret', word:0xd65f03c0 },
  ]);
  model.basicBlocks = [{startRow:0, rows:[0]}, {startRow:1, rows:[1]}];
  await wrapNativeEngine(t, ex => ({
    hex_auto_structure(...args) { return args[2] === 23 ? -1 : ex.hex_auto_structure(...args); },
  }));
  resetAllTelemetry();
  for (const mode of [{engineOnly:true}, {autoWasm:true}]) {
    assert.throws(() => decompile(model, {...opts, ...mode}),
      {code:'AUTO_WASM_REQUIRED',domain:'unshown_entries',operation:'hex_auto_structure'});
  }
  const manual = decompile(model, opts);
  assert.equal(manual.engine, 'wasm');
  assert.match(manual.pseudocode, /return/);
  assert.equal(manual.partial, true);
  assert.equal(manual.completeness, 'partial');
  assert.ok(manual.lossReasons.includes('unshown-entries-unavailable'));
  assert.ok(manual.warnings.includes('unshown-entries-unavailable'));
  assert.equal(getFallbackCounts()['decompile_result:js'] ?? 0, 0);
});

test('REG-ARM64-RENDERER-BOUNDARY: disabling the engine cannot authorize JS on the ARM64 screen', async () => {
  const { idaStyleLines } = await import('../../js/decompiler/ida-style.js');
  const rows = ['int increment(int a1)', '{', '    return a1 + 1;', '}'];
  const prior = globalThis.HEX_ENGINE;
  try {
    globalThis.HEX_ENGINE = 'js';
    assert.throws(() => idaStyleLines(rows, {engineOnly:true}), {code:'AUTO_WASM_REQUIRED'});
    assert.ok(idaStyleLines(rows, {_engine:'js'}).lines.some(line => line.includes('return')));
  } finally {
    if (prior === undefined) delete globalThis.HEX_ENGINE;
    else globalThis.HEX_ENGINE = prior;
  }
});
