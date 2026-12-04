import assert from 'node:assert/strict';
import test from 'node:test';
import { buildSemanticModel } from '../js/blocks.js';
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
