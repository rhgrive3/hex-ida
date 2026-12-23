// REG-UAC-SIGN-CHANGE-CAST: `ldrsb w8,[..]; tbz w8,#31` keeps its sign
// extension. The C++ tidy pass dropped `(int8_t)` in front of an unsigned byte
// load whenever the common type stayed the same, so the test was always false.
import assert from 'node:assert/strict';
import test from 'node:test';
import { liftReexecutableText } from '../../js/decompiler/ida-style.js';

/** `js` runs every pass in JavaScript; the default runs the WASM engine. */
function onEngine(engine, fn) {
  if (!engine) return fn();
  const had = Object.hasOwn(globalThis, 'HEX_ENGINE');
  const saved = globalThis.HEX_ENGINE;
  globalThis.HEX_ENGINE = engine;
  try { return fn(); } finally {
    if (had) globalThis.HEX_ENGINE = saved; else delete globalThis.HEX_ENGINE;
  }
}

const OPS = ['+', '-', '*', '&', '|', '^', '<', '<=', '>', '>=', '==', '!='];
const WIDTHS = [8, 16, 32, 64];
const TYPES = WIDTHS.flatMap((w) => [`int${w}_t`, `uint${w}_t`]);
const typeOf = (t) => ({ w: Number(/\d+/.exec(t)[0]), s: t[0] === 'i' });
const promote = (t) => (t.w < 32 ? { w: 32, s: true } : t);
const common = (a, b) => {
  const [x, y] = [promote(a), promote(b)];
  return x.w !== y.w ? (x.w > y.w ? x : y) : { w: x.w, s: x.s && y.s };
};
const convert = (v, t) => (t.s ? BigInt.asIntN(t.w, v) : BigInt.asUintN(t.w, v));
const samples = (t) => [0n, 1n, (1n << BigInt(t.w - 1)) - 1n, 1n << BigInt(t.w - 1), (1n << BigInt(t.w)) - 1n]
  .map((raw) => convert(raw, t));

function evaluate(x, xt, op, y, yt) {
  const c = common(xt, yt);
  const [a, b] = [convert(x, c), convert(y, c)];
  switch (op) {
    case '<': return BigInt(a < b);
    case '<=': return BigInt(a <= b);
    case '>': return BigInt(a > b);
    case '>=': return BigInt(a >= b);
    case '==': return BigInt(a === b);
    case '!=': return BigInt(a !== b);
    default: {
      const r = { '+': a + b, '-': a - b, '*': a * b, '&': a & b, '|': a | b, '^': a ^ b }[op];
      return convert(convert(r, c), { w: 64, s: false }); // as the 64-bit call argument
    }
  }
}

/** Boundary values of both sides; the rule itself is proved in tools/validation/uac-cast-drop-proof.py. */
function droppable(e, t, o, op) {
  return samples(e).every((x) => samples(o).every((y) =>
    evaluate(convert(x, t), t, op, y, o) === evaluate(x, e, op, y, o)));
}

for (const engine of [undefined, 'js']) {
  test(`a cast is dropped only when the value cannot change (${engine ?? 'default'})`, () => {
    const cases = [];
    for (const op of OPS) for (const e of TYPES) for (const t of TYPES) for (const o of TYPES) {
      if (typeOf(t).w >= typeOf(e).w) cases.push({ op, e, t, o });
    }
    for (let at = 0; at < cases.length; at += 64) {
      const part = cases.slice(at, at + 64);
      const { code } = onEngine(engine, () => liftReexecutableText([
        'uint64_t sub_1(uint64_t a1, uint64_t a2)', '{', 'uint64_t x0;',
        ...part.map((c, k) => `x0 = sub_${2000 + k}((${c.t})*(${c.e} *)(a1 + ${8 * k + 8}) ${c.op} *(${c.o} *)(a2 + ${8 * k + 8}));`),
        'return x0;', '}',
      ].join('\n')));
      part.forEach((c, k) => {
        const line = code.split('\n').find((l) => l.includes(`sub_${2000 + k}(`));
        assert.ok(line, `call ${k} missing\n${code}`);
        const kept = new RegExp(`\\(${c.t}\\)\\s*\\(*[^=<>&|^]*a1`).test(line.slice(line.indexOf('sub_')));
        if (!kept) {
          assert.ok(droppable(typeOf(c.e), typeOf(c.t), typeOf(c.o), c.op),
            `(${c.t})${c.e} ${c.op} ${c.o} lost its cast: ${line}`);
        }
      });
    }
  });

  test(`ldrsb + tbz #31 and csel lt stay signed (${engine ?? 'default'})`, () => {
    const { code } = onEngine(engine, () => liftReexecutableText(`uint64 sub_1(uint64 a1)
{
uint64 x0;
uint8_t __hex_stack_frame[4096] = {0};
uint64 sp = (uintptr_t)(__hex_stack_frame + sizeof(__hex_stack_frame));
x0 = sub_5(sp - 0xA0);
if (((int32)((uint32)(uint32_t)(int32_t)(int8_t)(*(uint8 *)(uintptr_t)(sp - 0x89))) & (1ULL << 31)) == 0) goto loc_1;
x0 = sub_6(*(uint64 *)(uintptr_t)(sp - 0xA0));
loc_1:
x0 = sub_7((int32_t)((uint32)(uint32_t)(int32_t)(int8_t)(*(uint8 *)(uintptr_t)(sp - 0x69))) < 0 ? 1 : 2);
return x0;
}`));
    assert.match(code, /\(int8_t\)[^;{]*& \(1ULL << 31\)/, code);
    assert.match(code, /sub_7\(\(int8_t\)[^;]*< 0 \? 1 : 2\)/, code);
  });
}
