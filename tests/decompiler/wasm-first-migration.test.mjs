import test from 'node:test';
import assert from 'node:assert/strict';

import { buildSemanticModel } from '../../js/blocks.js';
import { wasmDecompileArm64Function } from '../../js/core/hex-engine-bridge.js';
import { decompile, decompileWithProof } from '../../js/decompile.js';
import { EMPTY_NOTES, NoteStore } from '../../js/names.js';
import {
  DARWIN_ARM64_ABI,
  DARWIN_SWIFT_ARM64_ABI,
} from '../../js/targets/abi/index.js';
import {
  getFallbackCounts,
  getWasmCallCounts,
  resetAllTelemetry,
} from '../../js/core/wasm-telemetry.js';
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
