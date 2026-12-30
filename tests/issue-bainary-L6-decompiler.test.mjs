import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { buildSemanticModel } from '../js/blocks.js';
import { getHexEngineExports, resetHexEngineForTest } from '../js/core/hex-engine-wasm.js';
import { getFallbackCount } from '../js/core/wasm-telemetry.js';
import { decompile } from '../js/decompile.js';
import { decompile as baseDecompile } from '../js/decompile-base.js';
import { idaStyleLines } from '../js/decompiler/ida-style.js';

const BASE = 0x100000000n;

function makeModel(insns, opts = {}) {
  const instructions = insns.map((item, idx) => {
    const addr = BASE + BigInt(idx * 4);
    if (typeof item === 'string') {
      const [mn, ...rest] = item.trim().split(/\s+/);
      return { address: addr, row: idx, mnemonic: mn, mn, operands: rest.join(' '), opsText: rest.join(' ') };
    }
    return { address: addr, row: idx, ...item };
  });
  return {
    name: opts.name || 'sub_100000000',
    arch: 'arm64',
    startRow: 0,
    endRow: Math.max(0, instructions.length - 1),
    startAddress: BASE,
    instructions,
    basicBlocks: opts.basicBlocks || [{ index: 0, startRow: 0, endRow: Math.max(0, instructions.length - 1), isJoin: false, isLoopHeader: false }],
    flows: opts.flows || [],
    calls: opts.calls || [],
  };
}

test('idaStyleLines preserves indirect blr calls after `if (...) { ... return 0; }` in both WASM and JS', () => {
  const lines = [
    'uint64 sub_1005d5230(uint64 a1)',
    '{',
    '    uint64 x0 = a1;',
    '    uint64 x8 = 0, x19 = 0;',
    '    x19 = x0;',
    '    x0 = *(uint64 *)(x0 + 0x128);',
    '    if (x0 == 0) { x0 = x19; x0 = sub_101852068(x0); __ZdlPv(x0);',
    '    return 0; }',
    '    x8 = *(uint64 *)x0;',
    '    x8 = *(uint64 *)(x8 + 0x1E0);',
    '    x0 = ((uint64 (*)(uint64))x8)(x0);',
    '    return 0;',
    '}',
  ];
  for (const engine of ['wasm', 'js']) {
    const res = idaStyleLines(lines, { reexecutable: true, _engine: engine });
    const text = res.lines.map((l) => (typeof l === 'string' ? l : l.text)).join('\n');
    assert.match(text, /\(\s*\*\s*\)\s*\([^)]*\)\s*\)|0x1E0|480/, `engine=${engine} dropped indirect call:\n${text}`);
  }
});

test('baseDecompile does not fall back to legacyDecompile when an unreachable IR block is an empty synthetic exit block', () => {
  const extTarget = BASE + 0x4000n;
  const model = makeModel([
    { mnemonic: 'stp', mn: 'stp', operands: 'x29, x30, [sp, #-0x10]!' },
    { mnemonic: 'bl', mn: 'bl', operands: `#0x${(BASE + 0x1000n).toString(16)}`, isCall: true, callTarget: BASE + 0x1000n },
    { mnemonic: 'ldp', mn: 'ldp', operands: 'x29, x30, [sp], #0x10' },
    { mnemonic: 'b', mn: 'b', operands: `#0x${extTarget.toString(16)}`, isBranch: true, isCall: true, branchTarget: extTarget },
  ]);
  const syntheticIr = {
    entry: 0,
    blocks: [
      {
        index: 0,
        startRow: 0,
        endRow: 3,
        succ: [],
        pred: [],
        insts: [{ id: 'i0', op: 'RET', row: 3, address: BASE + 12n }],
        phis: [],
        memPhis: [],
        isEntry: true,
        isExit: true,
      },
      {
        index: 1,
        startRow: 1,
        endRow: 1,
        succ: [],
        pred: [],
        insts: [],
        phis: [],
        memPhis: [],
        isEntry: false,
        isExit: true,
      },
    ],
    instructions: [{ id: 'i0', op: 'RET', row: 3, address: BASE + 12n }],
  };
  const res = baseDecompile(model, {
    addr: BASE,
    ir: syntheticIr,
    rowOfAddress: (a) => Number((BigInt(a) - BASE) / 4n),
    addrOfRow: (r) => BASE + BigInt(r) * 4n,
    symbolFor: () => null,
  });
  assert.equal(res.semantic, true, res.warnings?.join('\n'));
  assert.equal(res.legacyFallback, undefined);
  assert.doesNotMatch((res.warnings || []).join('\n'), /disconnected or indirect targets/);
});

test('baseDecompile does not elide a real detached exit with an empty legacy IR block', () => {
  const raw = [
    { mn: 'mov', ops: 'w0, #1' },
    { mn: 'ret', ops: '' },
    { mn: 'mov', ops: 'w0, #2' },
    { mn: 'ret', ops: '' },
  ].map((insn, row) => ({ ...insn, row, address: BASE + BigInt(row * 4) }));
  const rowOfAddress = (addr) => {
    const offset = BigInt(addr) - BASE;
    return offset >= 0n && offset < BigInt(raw.length * 4) ? Number(offset / 4n) : null;
  };
  const addrOfRow = (row) => raw[row]?.address ?? null;
  const model = buildSemanticModel(raw, { startRow: 0, endRow: raw.length - 1, rowOfAddress, addrOfRow });
  assert.deepEqual(model.basicBlocks.map((b) => [b.startRow, b.endRow]), [[0, 1], [2, 3]]);
  const entryReturn = { id: 'i0', op: 'RET', row: 1, address: BASE + 4n };
  const ir = {
    entry: 0,
    blocks: [
      { index: 0, startRow: 0, endRow: 1, succ: [], pred: [], insts: [entryReturn], phis: [], memPhis: [], isEntry: true, isExit: true },
      { index: 1, startRow: 2, endRow: 3, succ: [], pred: [], insts: [], phis: [], memPhis: [], isEntry: false, isExit: true },
    ],
    instructions: [entryReturn],
  };
  const res = baseDecompile(model, {
    addr: BASE,
    ir,
    rowOfAddress,
    addrOfRow,
  });
  assert.equal(res.semantic, false);
  assert.equal(res.legacyFallback, true);
  assert.match((res.warnings || []).join('\n'), /disconnected or indirect targets use the isolated faithful fallback/);
});

test('decompile handles ObjC class method with allowGeneralObjcWasm without fallback', () => {
  const words = [0xD2800540, 0xD65F03C0]; // mov x0, #42; ret
  const model = makeModel(
    words.map((word, idx) => ({
      word,
      mnemonic: idx === 0 ? 'mov' : 'ret',
      mn: idx === 0 ? 'mov' : 'ret',
      operands: idx === 0 ? 'x0, #0x2a' : '',
    })),
    { name: '+[L6ObjCClass value]' },
  );
  const res = decompile(model, {
    addr: BASE,
    name: '+[L6ObjCClass value]',
    allowGeneralObjcWasm: true,
    rowOfAddress: (a) => Number((BigInt(a) - BASE) / 4n),
    addrOfRow: (r) => BASE + BigInt(r) * 4n,
  });
  assert.equal(res.wasmAccelerated, true);
  assert.equal(res.legacyFallback, undefined);
  assert.match(res.pseudocode, /42|0x2a/i);
});

test('REG-AUTO-OBJC-C automatic ARM64 methods preserve the native getter, setter and category result', () => {
  const manifest = JSON.parse(readFileSync(new URL('./fixtures/decomp-golden/manifest.json', import.meta.url)));
  const jsBefore = getFallbackCount('decompile_result:js');
  const rejectedBefore = getFallbackCount('decompile:unsupported_objc_name');
  for (const [name, statement] of [
    ['-[Foo count]', 'return *(uint32_t *)((uint64_t)a1 + *(int32_t *)unk_0);'],
    ['-[Foo setCount:]', '*(uint32_t *)((uint64_t)a1 + *(int32_t *)unk_0) = a3;'],
    ['-[Foo(Cat) p]', 'return 7;'],
  ]) {
    const entry = manifest.functions.find(row => row.name === name);
    const addr = BigInt(entry.base);
    const model = { architecture: 'arm64', instructions: entry.words_hex.map((word, row) =>
      ({ word: Number(word), row, address: addr + BigInt(4 * row) })) };
    const result = decompile(model, { name, addr, autoWasm: true });
    const explicit = decompile(model, { name, addr, allowGeneralObjcWasm: true });
    assert.equal(result.engine, 'wasm');
    assert.equal(result.pseudocode, explicit.pseudocode);
    assert.deepEqual(result.sourceMap, explicit.sourceMap);
    assert.ok(result.lines.some(line => line.text === statement && line.address != null), result.pseudocode);
  }
  assert.equal(getFallbackCount('decompile:unsupported_objc_name'), rejectedBefore);
  assert.equal(getFallbackCount('decompile_result:js'), jsBefore);
});

test('REG-AUTO-OBJC-C class methods respect manual mode, explicit opt-out and malformed names', () => {
  const model = { architecture: 'arm64', name: '+[Counter value]', instructions: [
    { row: 0, address: BASE, word: 0xd2800540, mn: 'mov', operands: 'x0, #42' },
    { row: 1, address: BASE + 4n, word: 0xd65f03c0, mn: 'ret', operands: '' },
  ] };
  const automatic = decompile(model, { autoWasm: true });
  assert.equal(automatic.engine, 'wasm');
  assert.match(automatic.pseudocode, /return 42;/);
  const multi = decompile(model, { autoWasm: true, name: '-[Counter(Fields) set:forKey:]' });
  assert.equal(multi.engine, 'wasm');
  assert.match(multi.pseudocode, /return 42;/);
  const jsBefore = getFallbackCount('decompile_result:js');
  for (const opts of [{ allowGeneralObjcWasm: false }, { objcSyntax: 'objc' },
    { name: '-[Counter value' }, { name: '+[Counter\nvalue]' }, { name: '-[Counter set:forKey]' }]) {
    assert.throws(() => decompile(model, { autoWasm: true, ...opts }),
      { code: 'AUTO_WASM_REQUIRED', domain: 'decompile', operation: 'wasm_rejected' });
  }
  assert.equal(getFallbackCount('decompile_result:js'), jsBefore);
  const manual = decompile(model, { _engine: 'auto' });
  assert.equal(manual.engine, 'js');
  assert.equal(manual.fallbackReason, 'wasm_rejected');
  const explicit = decompile(model, { _engine: 'js', allowGeneralObjcWasm: true });
  assert.equal(explicit.engine, 'js');
  assert.equal(explicit.fallbackReason, 'wasm_disabled');
});

test('REG-AUTO-OBJC-C native resource rejection cannot retry with a JS-rewritten name', t => {
  const name = '-[Counter update:]';
  const model = makeModel(Array(32769).fill({ word: 0xd503201f }), { name });
  resetHexEngineForTest();
  t.after(resetHexEngineForTest);
  const Native = WebAssembly.Instance;
  const uploads = [];
  try {
    WebAssembly.Instance = function(module, imports) {
      const ex = new Native(module, imports).exports;
      return { exports: { ...ex, hex_engine_decompile_arm64(...args) {
        uploads.push(new TextDecoder().decode(new Uint8Array(ex.memory.buffer, args[3], args[4])));
        return ex.hex_engine_decompile_arm64(...args);
      } } };
    };
    assert.ok(getHexEngineExports());
  } finally {
    WebAssembly.Instance = Native;
  }
  const before = getFallbackCount('decompile:wasm_status_3');
  assert.throws(() => decompile(model, { autoWasm: true, allowGeneralObjcWasm: true }),
    { code: 'AUTO_WASM_REQUIRED', domain: 'decompile', operation: 'wasm_rejected' });
  assert.equal(getFallbackCount('decompile:wasm_status_3'), before + 1);
  assert.deepEqual(uploads, [name]);
});
