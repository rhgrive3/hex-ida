import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';

const root = realpathSync(process.env.HEX_ACCEPTANCE_ROOT ?? fileURLToPath(new URL('../../../', import.meta.url)));
const load = (module) => import(pathToFileURL(join(root, module)));
const [
  { parseOperands },
  { getHexEngineExports },
  { buildSemanticV2CompatibilityPipeline },
  { ARM64_ARCHITECTURE },
] = await Promise.all([
  load('js/arm64.js'),
  load('js/core/hex-engine-wasm.js'),
  load('js/semantics/compat/index.js'),
  load('js/targets/architecture/index.js'),
]);

const base = 0x2000n;
const ret = [0xd65f03c0, 'ret', ''];

function decode([word, mnemonic, operands], address = base) {
  const rawBytes = new Uint8Array(4);
  new DataView(rawBytes.buffer).setUint32(0, word, true);
  return { address, word, rawBytes, mnemonic, operands, ops: parseOperands(operands), mode: 'a64' };
}

function lift(record) {
  const instructionId = 'isa-acceptance-instruction';
  return ARM64_ARCHITECTURE.liftExact({ ...record, instructionId, origin: { instructionIds: [instructionId] } });
}

test('ARM64 MachineEffects exactness honors supplied instruction encoding', (t) => {
  const add = [0x8b020020, 'add', 'x0, x1, x2'];
  const matchingAdd = lift(decode(add));
  const matchingRet = lift(decode(ret));
  const hasX0Write = (bundle) => bundle?.operations.some(({ kind, register }) => kind === 'register-write' && register?.registerId === 'x0');
  assert.equal(matchingAdd?.completeness, 'exact');
  assert.ok(hasX0Write(matchingAdd));
  assert.equal(matchingRet?.completeness, 'exact');
  assert.equal(matchingRet?.controlEffect.kind, 'return');
  assert.ok(!hasX0Write(matchingRet));

  const contradictory = lift(decode([ret[0], add[1], add[2]]));
  const measured = {
    completeness: contradictory?.completeness ?? 'no-result',
    control: contradictory?.controlEffect.kind ?? 'no-result',
    x0Write: Boolean(hasX0Write(contradictory)),
  };
  t.diagnostic(JSON.stringify(measured));
  if (measured.completeness === 'exact') {
    // Rejecting the contradiction or correcting the decode from the supplied
    // bytes are both valid. An exact result must describe the actual RET word.
    assert.deepEqual(measured, { completeness: 'exact', control: 'return', x0Write: false });
  }
});

const diamond = [
  [0x34000060, 'cbz', 'w0, #0x200c'],
  [0x7100003f, 'cmp', 'w1, #0'],
  [0x14000002, 'b', '#0x2010'],
  [0x7100005f, 'cmp', 'w2, #0'],
  [0x54000060, 'b.eq', '#0x201c'],
  [0x52800020, 'mov', 'w0, #1'], ret,
  [0x52800040, 'mov', 'w0, #2'], ret,
];

test('semantic SSA connects both CMP definitions to the merged Z read', () => {
  const decoded = diamond.map((instruction, index) => ({ decoded: decode(instruction, base + 4n * BigInt(index)) }));
  const block = (key, start, end, successors = []) => ({
    key,
    startAddress: decoded[start].decoded.address,
    instructions: decoded.slice(start, end),
    successors: successors.map(([to, kind]) => ({ to, kind })),
  });
  const result = buildSemanticV2CompatibilityPipeline({
    architecturePlugin: ARM64_ARCHITECTURE,
    decoderSemanticVersion: 'acceptance-fixture',
    binaryId: 'arm64-flag-diamond',
    sliceId: 'arm64',
    addressWidthBits: 64,
    entryBlockKey: 'entry',
    blocks: [
      block('entry', 0, 1, [['right', 'conditional-true'], ['left', 'conditional-false']]),
      block('left', 1, 3, [['join', 'branch']]),
      block('right', 3, 4, [['join', 'fallthrough']]),
      block('join', 4, 5, [['yes', 'conditional-true'], ['no', 'conditional-false']]),
      block('no', 5, 7),
      block('yes', 7, 9),
    ],
  });
  const { definitions, uses } = result.ssa;
  const isZ = (entry) => entry?.proof?.variableIdentity?.physicalIdentity?.flagId === 'NZCV.Z';
  const phi = definitions.find((definition) => isZ(definition) && definition.kind === 'phi');
  assert.ok(phi, 'two independent compare instructions must merge their Z definitions');
  const definitionByValue = new Map(definitions.map((definition) => [definition.valueId, definition]));
  const [leftCompare, rightCompare, branch] = [1, 3, 4].map((index) => result.instrumentation.instructions[index]);
  const incoming = new Map(phi.incoming.map(({ predecessorBlockId, valueId }) => [predecessorBlockId, definitionByValue.get(valueId)]));
  assert.equal(incoming.size, 2);
  for (const producer of [leftCompare, rightCompare]) {
    const definition = incoming.get(producer.blockId);
    assert.ok(isZ(definition), 'a predecessor must reach the merge with a Z definition');
    assert.ok(definition.origin.instructionIds.includes(producer.instructionId));
  }
  const read = uses.find((use) => isZ(use) && use.origin.instructionIds.includes(branch.instructionId));
  assert.equal(read?.valueId, phi.valueId, 'B.EQ must consume the merged Z definition');
});

function decompileRaw(words, name, t) {
  const engine = getHexEngineExports();
  assert.ok(engine, 'expected a live shipped WASM instance');
  engine.hex_engine_scratch_reset();
  const wordsPtr = engine.hex_engine_scratch_alloc(words.length * 4);
  const symbol = new TextEncoder().encode(name);
  const symbolPtr = engine.hex_engine_scratch_alloc(symbol.length);
  assert.ok(wordsPtr && symbolPtr);
  const memory = new DataView(engine.memory.buffer);
  words.forEach((word, index) => memory.setUint32(wordsPtr + index * 4, word, true));
  new Uint8Array(engine.memory.buffer, symbolPtr, symbol.length).set(symbol);
  const status = engine.hex_engine_decompile_arm64(wordsPtr, words.length, base, symbolPtr, symbol.length, 0);
  const tier = engine.hex_engine_decompile_last_tier();
  const emitter = engine.hex_engine_decompile_get_emitter_id();
  const loss = engine.hex_engine_decompile_get_loss_flags();
  t.diagnostic(`WASM status=${status}, tier=${tier}, emitter=${emitter}, loss=${loss}`);
  assert.equal(status, 0, 'the native decompiler must accept the complete fixture');
  assert.equal(loss, 0, 'the returned program must be semantically complete');
  const ptr = engine.hex_engine_decompile_get_text_ptr();
  const len = engine.hex_engine_decompile_get_text_len();
  assert.ok(ptr && len, 'the native decompiler must publish source');
  return new TextDecoder().decode(new Uint8Array(engine.memory.buffer, ptr, len));
}

function run(command, args) {
  const output = spawnSync(command, args, { encoding: 'utf8', timeout: 15_000 });
  assert.ifError(output.error);
  assert.equal(output.status, 0, `${command} exited ${output.status}\n${output.stderr}`);
  return output.stdout.trim();
}

function executeC(emitted, calls) {
  const dir = mkdtempSync(join(tmpdir(), 'hex-acceptance-isa-'));
  try {
    const input = join(dir, 'fixture.c');
    const executable = join(dir, 'fixture');
    const invocations = calls.map((call) => `    printf("%u\\n", (unsigned)(${call}));`).join('\n');
    writeFileSync(input, `#include <math.h>\n#include <stdint.h>\n#include <stdio.h>\n${emitted}\nint main(void) {\n${invocations}\n    return 0;\n}\n`);
    run(process.env.CC || 'cc', ['-std=c11', '-pedantic-errors', '-fno-fast-math', input, '-o', executable]);
    return run(executable, []).split('\n').map(Number);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

test('native decompiler keeps the reaching NZCV definition on every predecessor', (t) => {
  const name = 'isa_flag_diamond';
  const emitted = decompileRaw(diamond.map(([word]) => word), name, t);
  const inputs = [[0, 0, 1], [0, 1, 0], [1, 0, 1], [1, 1, 0]];
  const expected = inputs.map(([w0, w1, w2]) => (w0 === 0 ? w2 : w1) === 0 ? 2 : 1);
  const measured = executeC(emitted, inputs.map((args) => `${name}(${args.join(', ')})`));
  assert.deepEqual(measured, expected);
});

test('native FCMP predicates preserve ordered and unordered outcomes in emitted C', (t) => {
  const branchOnCarry = 'isa_fcmp_hs';
  const branchOnSignedLess = 'isa_fcmp_lt';
  const words = (condition) => [
    0x1e612000, 0x54000060 | condition, // FCMP D0, D1; B.cond +12
    0x52800020, ret[0], 0x52800040, ret[0], // each path returns 1 or 2
  ];
  const emitted = [
    decompileRaw(words(2), branchOnCarry, t),
    decompileRaw(words(11), branchOnSignedLess, t),
  ].join('\n');
  const inputs = [
    ['1.0', '2.0', 0b1000],
    ['2.0', '2.0', 0b0110],
    ['2.0', '1.0', 0b0010],
    ['NAN', '1.0', 0b0011],
    ['1.0', 'NAN', 0b0011],
  ];
  const calls = inputs.flatMap(([a, b]) => [`${branchOnCarry}(${a}, ${b})`, `${branchOnSignedLess}(${a}, ${b})`]);
  const expected = inputs.flatMap(([, , nzcv]) => [
    (nzcv & 0b0010) !== 0 ? 2 : 1, // HS tests C.
    ((nzcv >> 3) & 1) !== (nzcv & 1) ? 2 : 1, // LT tests N != V.
  ]);
  const measured = executeC(emitted, calls);
  t.diagnostic(JSON.stringify({ calls, expected, measured }));
  assert.deepEqual(measured, expected);
});
