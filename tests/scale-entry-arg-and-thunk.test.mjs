import test from 'node:test';
import assert from 'node:assert/strict';
import {
  scanArm64EntryArgRegs,
  postprocessWasmGeneralC,
} from '../js/core/hex-engine-bridge.js';

function withEngineMode(mode, fn) {
  const prev = globalThis.HEX_ENGINE;
  globalThis.HEX_ENGINE = mode;
  try {
    return fn();
  } finally {
    if (prev === undefined) delete globalThis.HEX_ENGINE;
    else globalThis.HEX_ENGINE = prev;
  }
}

function wordsToBytes(words) {
  const buf = new Uint8Array(words.length * 4);
  const dv = new DataView(buf.buffer);
  for (let i = 0; i < words.length; i += 1) {
    dv.setUint32(i * 4, words[i] >>> 0, true);
  }
  return buf;
}

// Encode B #imm26 (word offset)
function encodeB(wordDelta) {
  return (0x14000000 | (wordDelta & 0x03ffffff)) >>> 0;
}

// Encode BL #imm26 (word offset)
function encodeBL(wordDelta) {
  return (0x94000000 | (wordDelta & 0x03ffffff)) >>> 0;
}

const NOP = 0xd503201f;
const RET = 0xd65f03c0;
const STP_X29_X30_PRE = 0xa9bf7bfd;
const MOV_X29_SP = 0x910003fd;
const LDP_X29_X30_POST = 0xa8c17bfd;
const ADD_X0_X0_1 = 0x91000400; // add x0, x0, #1
const ADD_X0_X1_1 = 0x91000420; // add x0, x1, #1
const ADD_X0_X2_1 = 0x91000440; // add x0, x2, #1
const MOVZ_X0_0 = 0xd2800000;   // mov x0, #0

test('scanArm64EntryArgRegs: forward in-window B #imm26 continues scan without marking isTailThunk', () => {
  // i=0: add x0, x0, #1
  // i=1: b +2 (-> i=3, skips i=2)
  // i=2: mov x0, #0 (skipped)
  // i=3: add x0, x1, #1 (reads x1)
  // i=4: ret
  const bytes = wordsToBytes([
    ADD_X0_X0_1,
    encodeB(2),
    MOVZ_X0_0,
    ADD_X0_X1_1,
    RET,
  ]);
  const res = withEngineMode('wasm', () => scanArm64EntryArgRegs(bytes));
  assert.deepEqual(res, { intCount: 2, fpCount: 0, isTailThunk: false });
});

test('scanArm64EntryArgRegs: out-of-window or backward B #imm26 remains isTailThunk', () => {
  const outOfWindow = wordsToBytes([ADD_X0_X0_1, encodeB(200), RET]);
  const resOut = withEngineMode('wasm', () => scanArm64EntryArgRegs(outOfWindow));
  assert.deepEqual(resOut, { intCount: 1, fpCount: 0, isTailThunk: true });

  const backward = wordsToBytes([ADD_X0_X0_1, encodeB(-1), RET]);
  const resBack = withEngineMode('wasm', () => scanArm64EntryArgRegs(backward));
  assert.deepEqual(resBack, { intCount: 1, fpCount: 0, isTailThunk: true });
});

test('postprocessWasmGeneralC: 1-hop thin BL wrapper to known ABI clears hasUnprovenCallArgs', () => {
  // Caller at 0x1000 calls sub_2000 (unnamed).
  // 0x2000: stp x29, x30, [sp, #-0x10]! ; mov x29, sp ; bl 0x3000 ; ldp x29, x30, [sp], #0x10 ; ret
  // 0x3000: symbolFor -> 'free' (1-arg void ABI)
  const wrapperBytes = wordsToBytes([
    STP_X29_X30_PRE,
    MOV_X29_SP,
    encodeBL((0x3000 - 0x2008) / 4),
    LDP_X29_X30_POST,
    RET,
  ]);
  const rawC = [
    'uint64 sub_2000 (__HEX_ANY_ARGS);',
    'uint64 caller_fn(uint64 a1)',
    '{',
    '    uint64 x0 = a1;',
    '    sub_2000(/* arguments unknown */);',
    '    return 0;',
    '}',
  ].join('\n');

  const out = postprocessWasmGeneralC(rawC, {
    baseAddr: 0x1000n,
    symbolFor: (addr) => (addr === 0x3000n ? 'free' : null),
    readBytes: (addr, len) => (addr === 0x2000n ? wrapperBytes.subarray(0, len) : null),
  });
  assert.equal(out.hasUnprovenCallArgs, false);
  assert.equal(out.text.includes('/* arguments unknown */'), false);
  assert.ok(out.text.includes('sub_2000(x0);'));
});

test('postprocessWasmGeneralC: 2-hop thin BL -> B wrapper to concrete callee body resolves args', () => {
  // 0x2000: stp; mov; bl 0x2400; ldp; ret
  // 0x2400: nop; b 0x2800
  // 0x2800: add x0, x2, #1; ret (reads x2 -> 3 int args, !isTailThunk)
  const hop1 = wordsToBytes([
    STP_X29_X30_PRE,
    MOV_X29_SP,
    encodeBL((0x2400 - 0x2008) / 4),
    LDP_X29_X30_POST,
    RET,
  ]);
  const hop2 = wordsToBytes([
    NOP,
    encodeB((0x2800 - 0x2404) / 4),
  ]);
  const targetBody = wordsToBytes([
    ADD_X0_X2_1,
    RET,
  ]);
  const mem = new Map([
    [0x2000n, hop1],
    [0x2400n, hop2],
    [0x2800n, targetBody],
  ]);

  const rawC = [
    'uint64 sub_2000 (__HEX_ANY_ARGS);',
    'uint64 caller_fn(uint64 a1, uint64 a2, uint64 a3)',
    '{',
    '    uint64 x0 = a1;',
    '    uint64 x1 = a2;',
    '    uint64 x2 = a3;',
    '    x0 = sub_2000(/* arguments unknown */);',
    '    return x0;',
    '}',
  ].join('\n');

  const out = postprocessWasmGeneralC(rawC, {
    baseAddr: 0x1000n,
    symbolFor: () => null,
    readBytes: (addr, len) => {
      const b = mem.get(addr);
      return b ? b.subarray(0, len) : null;
    },
  });
  assert.equal(out.hasUnprovenCallArgs, false);
  assert.equal(out.text.includes('/* arguments unknown */'), false);
  assert.ok(out.text.includes('sub_2000(x0, x1, x2);'));
});

test('postprocessWasmGeneralC: 1-hop thin BL wrapper to named __stubs symbol with caller args clears hasUnprovenCallArgs', () => {
  const wrapperBytes = wordsToBytes([
    STP_X29_X30_PRE,
    MOV_X29_SP,
    encodeBL((0x3000 - 0x2008) / 4),
    LDP_X29_X30_POST,
    RET,
  ]);
  const rawC = [
    'uint64 sub_2000 (__HEX_ANY_ARGS);',
    'uint64 caller_fn(uint64 a1)',
    '{',
    '    uint64 x0 = 0;',
    '    uint64 x1 = 0;',
    '    x0 = a1;',
    '    x1 = 42;',
    '    sub_2000(/* arguments unknown */);',
    '    return 0;',
    '}',
  ].join('\n');

  const out = postprocessWasmGeneralC(rawC, {
    baseAddr: 0x1000n,
    symbolFor: (addr) => (addr === 0x3000n ? '_custom_runtime_fatal' : null),
    readBytes: (addr, len) => (addr === 0x2000n ? wrapperBytes.subarray(0, len) : null),
  });
  assert.equal(out.hasUnprovenCallArgs, false);
  assert.equal(out.text.includes('/* arguments unknown */'), false);
  assert.ok(out.text.includes('sub_2000(x0, x1);'));
});

test('postprocessWasmGeneralC: non-thin multi-BL wrapper remains fail-closed', () => {
  // Two BLs inside 16 insns -> must NOT treat first BL as sole wrapper target
  const multiBl = wordsToBytes([
    STP_X29_X30_PRE,
    MOV_X29_SP,
    encodeBL((0x3000 - 0x2008) / 4),
    encodeBL((0x4000 - 0x200c) / 4),
    LDP_X29_X30_POST,
    RET,
  ]);
  const rawC = [
    'uint64 sub_2000 (__HEX_ANY_ARGS);',
    'uint64 caller_fn(uint64 a1)',
    '{',
    '    uint64 x0 = a1;',
    '    sub_2000(/* arguments unknown */);',
    '    return 0;',
    '}',
  ].join('\n');

  const out = postprocessWasmGeneralC(rawC, {
    baseAddr: 0x1000n,
    symbolFor: (addr) => (addr === 0x3000n ? 'free' : null),
    readBytes: (addr, len) => (addr === 0x2000n ? multiBl.subarray(0, len) : null),
  });
  assert.equal(out.hasUnprovenCallArgs || out.text.includes('/* arguments unknown */'), true);
});

const unknownCall = 'sub_10100(/* arguments unknown */)';
const declaration = 'uint64 sub_10100 (__HEX_ANY_ARGS);';
const caller = (...body) => [declaration, 'uint64 f(uint64 a1)', '{', ...body, '}'].join('\n');
const namedTarget = addr => addr === 0x10100n ? 'worker_fn' : null;

test('REG-ARG-SCAN-CACHE: late bytes replace a missing direct or wrapped callee', () => {
  const source = caller('x0 = a1;', 'return ' + unknownCall + ';');
  for (const wrapped of [false, true]) {
    const fileBytes = new Uint8Array(4);
    let body = null;
    const readBytes = addr => wrapped && addr === 0x10100n ? wordsToBytes([encodeB(64)]) : body;
    const render = mode => withEngineMode(mode, () => postprocessWasmGeneralC(source,
      { fileBytes, readBytes, symbolFor: namedTarget }));
    assert.match(render('wasm').text, /return worker_fn\(x0\);/);
    body = wordsToBytes([ADD_X0_X2_1, RET]);
    assert.match(render('auto').text, /return worker_fn\(x0, x1, x2\);/);
  }
});

test('REG-ARG-SCAN-WINDOW: zero reads before a limit or BL cannot prove a void parameter list', () => {
  const truncated = wordsToBytes([...Array(64).fill(NOP), ADD_X0_X2_1, RET]);
  for (const [entry, target] of [
    [truncated, null],
    [wordsToBytes([encodeB(64)]), truncated],
    [wordsToBytes([MOVZ_X0_0, encodeBL(63), RET]), wordsToBytes([ADD_X0_X2_1, RET])],
  ]) {
    for (const mode of ['wasm', 'auto']) {
      const out = withEngineMode(mode, () => postprocessWasmGeneralC(caller('x0 = a1;', 'return ' + unknownCall + ';'), {
        symbolFor: namedTarget,
        readBytes: (addr, len) => (addr === 0x10100n ? entry : target)?.subarray(0, len),
      }));
      assert.equal(out.hasUnprovenCallArgs, true, out.text);
      assert.ok(out.text.includes(unknownCall));
      assert.doesNotMatch(out.text, /worker_fn\(void\)/);
    }
  }
});

test('REG-ARG-SCAN-PROTO: nested variadic calls retain their unresolved declaration', () => {
  for (const mode of ['js', 'wasm', 'auto']) {
    const out = withEngineMode(mode, () => postprocessWasmGeneralC(caller('x0 = a1;', 'return (' + unknownCall + ');'),
      { symbolFor: () => 'printf' }));
    assert.ok(out.text.includes(declaration), out.text);
    assert.ok(out.text.includes(unknownCall));
    assert.equal(out.hasUnprovenCallArgs, true);
  }
});

test('REG-ARG-SCAN-PROTO: dummy declaration does not consume the 16 KiB inference budget', () => {
  const render = pad => withEngineMode('auto', () => postprocessWasmGeneralC(
    caller('x0 = a1;', 'x1 = 2;', ' '.repeat(pad) + 'return ' + unknownCall + ';'), { symbolFor: () => 'printf' }));
  const out = render(16269);
  assert.match(out.text, /printf\(.*x0, x1\);/);
  assert.doesNotMatch(out.text, /__HEX_ANY_ARGS|arguments unknown/);
  assert.equal(out.hasUnprovenCallArgs, false);
  assert.throws(() => render(16384), { code: 'AUTO_WASM_REQUIRED', operation: 'hex_infer_caller_arg_regs' });
});

test('REG-ARG-SCAN-PROTO: unresolved siblings keep their declarations outside the scan window', () => {
  const names = new Map([[0x10100n, 'printf'], [0x10200n, 'fprintf'], [0x10300n, 'scanf']]);
  const declaration = hex => `uint64 sub_${hex} (__HEX_ANY_ARGS);`;
  const source = [
    ...['10100', '10200', '10300'].map(declaration),
    'uint64 f(uint64 a1)', '{',
    'if (a1 == 1) return (sub_10100(/* arguments unknown */));',
    'if (a1 == 2) return (sub_10200(/* arguments unknown */));',
    'x0 = a1;', 'x1 = 2;',
    ' '.repeat(16118) + 'return sub_10300(/* arguments unknown */);', '}',
  ].join('\n');
  const result = withEngineMode('auto', () => postprocessWasmGeneralC(source, { symbolFor: addr => names.get(addr) }));
  assert.match(result.text, /scanf\(.*x0, x1\);/);
  assert.ok(result.text.includes(declaration('10100')));
  assert.ok(result.text.includes(declaration('10200')));
  assert.ok(!result.text.includes(declaration('10300')));
  assert.equal(result.hasUnprovenCallArgs, true);
});
