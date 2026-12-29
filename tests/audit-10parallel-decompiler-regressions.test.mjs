import test from 'node:test';
import assert from 'node:assert/strict';

import { buildSampleBinary } from '../js/sample.js';
import { openBinary } from '../js/binary/index.js';
import {
  initHexEngineWasmAsync,
  classifySectionWasm,
  HEX_SEC_CLASS_RODATA,
  HEX_SEC_CLASS_STRING_DATA,
  inferCallerDefinedArgRegs,
  wasmDecompileArm64Function,
} from '../js/core/hex-engine-bridge.js';
import { idaStyleText } from '../js/decompiler/ida-style.js';
import { makeInstruction } from '../js/blocks-base.js';

test('Mach-O __TEXT,__cstring has perms.execute === false and openBinary({ strings: true }) finds strings', async () => {
  await initHexEngineWasmAsync();
  const bytes = buildSampleBinary();
  const res = openBinary(bytes, { strings: true });
  const cstr = res.sections.find((s) => /__cstring/i.test(s.name || ''));
  assert.ok(cstr, '__cstring section must exist');
  assert.equal(cstr.perms.execute, false, '__cstring must not be marked executable');
  assert.equal(cstr.perms.read, true);
  assert.ok(Array.isArray(res.strings) && res.strings.length > 0, 'openBinary({ strings: true }) must extract __cstring entries');
  assert.ok(res.strings.some((s) => /damage dealt to enemy/.test(s.text || s.value || '')), 'must find sample damage string');

  const cls = classifySectionWasm(cstr, false);
  assert.ok((cls & HEX_SEC_CLASS_RODATA) !== 0, '__cstring must classify as RODATA');
  assert.ok((cls & HEX_SEC_CLASS_STRING_DATA) !== 0, '__cstring must classify as STRING_DATA');
});

test('Sample Mach-O ARM64 _apply_damage, _greet, and _main decompile with strings and live return values', async () => {
  await initHexEngineWasmAsync();
  const bytes = buildSampleBinary();
  const res = openBinary(bytes, { strings: true });
  const syms = res.symbols || [];
  const byName = new Map(syms.map((s) => [s.name, s]));
  const symByAddr = new Map(syms.filter((s) => s.address != null).map((s) => [BigInt(s.address), s.name]));
  const stringMap = new Map();
  for (const s of (res.strings || [])) {
    const k = Number(s.address ?? s.addr);
    if (!stringMap.has(k) || s.encoding === "utf8") stringMap.set(k, s.text ?? s.value);
  }
  const stringAt = (addr) => stringMap.get(Number(addr)) ?? null;
  const textSec = res.sections.find((s) => /__text/i.test(s.name || ''));
  assert.ok(textSec, '__text section must exist');

  const sortedTextSyms = syms
    .filter((s) => s.address != null && BigInt(s.address) >= BigInt(textSec.address) && BigInt(s.address) < BigInt(textSec.address) + BigInt(textSec.size))
    .sort((a, b) => Number(BigInt(a.address) - BigInt(b.address)));

  const decompFn = (name) => {
    const fn = byName.get(name);
    assert.ok(fn, `symbol ${name} must exist`);
    const idx = sortedTextSyms.findIndex((s) => s.name === name);
    const nextAddr = idx >= 0 && idx + 1 < sortedTextSyms.length
      ? sortedTextSyms[idx + 1].address
      : BigInt(textSec.address) + BigInt(textSec.size);
    const size = Math.max(4, Number(fn.size || (BigInt(nextAddr) - BigInt(fn.address))));
    const off = Number(BigInt(fn.address) - BigInt(textSec.address));
    const slice = bytes.subarray(Number(textSec.fileOffset) + off, Number(textSec.fileOffset) + off + size);
    const dv = new DataView(slice.buffer, slice.byteOffset, slice.byteLength);
    const words = new Uint32Array(Math.floor(slice.byteLength / 4));
    for (let i = 0; i < words.length; i++) words[i] = dv.getUint32(i * 4, true);

    const raw = wasmDecompileArm64Function({
      words,
      baseAddr: BigInt(fn.address),
      funcName: name,
      // REG-GLOBAL-DISPLAY-STRING: keep linked Mach-O string addresses for the display pass.
      globalDataDisplay: true,
      symbolFor: (a) => symByAddr.get(BigInt(a)) ?? null,
      fileBytes: bytes,
      sections: res.sections,
    });
    const code = raw?.pseudocode;
    assert.ok(typeof code === 'string' && code.length > 0, `wasmDecompileArm64Function must return code for ${name}`);
    return idaStyleText(code, { stringAt, _engine: 'wasm' }).code;
  };

  const dmg = decompFn('_apply_damage');
  assert.match(dmg, /damage dealt to enemy/, '_apply_damage must resolve format string');
  assert.match(dmg, /\breturn\s+(?:v\d+|stack_buf\[\d+\])\s*;/, '_apply_damage must return the computed damage variable');
  assert.doesNotMatch(dmg, /call_\d+\s*=\s*x0\s*=/, 'no double assignment call_N = x0 =');

  const greet = decompFn('_greet');
  assert.match(greet, /Hello from the sample binary!/, '_greet must resolve greeting string');

  const mainOut = decompFn('_main');
  assert.match(mainOut, /frame\.local_10\s*=\s*_add\(3, 4\);/, '_main must call _add(3, 4)');
  assert.doesNotMatch(mainOut, /\bx1_1\b/, '_main must not read an uninitialized x1_1');
  assert.match(mainOut, /\b(v\d+) = _sum_to\(10\);\s+(v\d+) = frame\.local_10;\s+(v\d+) = \1 \+ \2;\s+frame\.local_c = \3;/);
  assert.match(mainOut, /return frame\.local_c;/);
});

test('WASM idaStyleText preserves string literals on forward_substitute, avoids __hexlit collisions, and keeps -> intact', async () => {
  await initHexEngineWasmAsync();

  const fsub = idaStyleText(`int f(void)
{
    int call_1;
    call_1 = puts("hello world");
    return call_1;
}`, { _engine: 'wasm' }).code;
  assert.match(fsub, /return puts\("hello world"\);/);

  const hexlit = idaStyleText(`int g(int cond)
{
    const char *v1;
    v1 = "world";
    printf("hello %s\\n", v1);
    return cond ? 1 : 0;
}`, { _engine: 'wasm' }).code;
  assert.match(hexlit, /printf\("hello %s\\n",\s*"world"\);/);

  const tern = idaStyleText(`const char *pick(int c)
{
    const char *r;
    if (c) {
        r = "yes";
    } else {
        r = "no";
    }
    return r;
}`, { _engine: 'wasm' }).code;
  assert.doesNotMatch(tern, /__hexlit/);
  assert.match(tern, /"yes"/);
  assert.match(tern, /"no"/);
  assert.match(tern, /\breturn\b/);

  const arrow = idaStyleText(`struct S { int flag; };
int check_ptr(struct S *p)
{
    if (!(p->flag)) {
        return 1;
    }
    return 0;
}`, { _engine: 'wasm' }).code;
  assert.doesNotMatch(arrow, /p-\s*<=/);
  assert.match(arrow, /p->flag/);

  const strAt = (addr) => (Number(addr) === 0x1000 ? 'val=%d' : null);
  const variadic = idaStyleText(`int fmt(char *buf)
{
    return snprintf(buf, 0x1000, 0x1000, 42);
}`, { stringAt: strAt, _engine: 'wasm' }).code;
  assert.match(variadic, /snprintf\(buf,\s*(?:0x1000|4096),\s*"val=%d",\s*42\)/);
});

test('inferCallerDefinedArgRegs does not treat C-style cast as a prior indirect call', async () => {
  await initHexEngineWasmAsync();
  const lines = [
    '    x0 = a1;',
    '    x1 = (uint32_t)(a2 + 1);',
    '    sub_1000(/* arguments unknown */);',
  ];
  const res = inferCallerDefinedArgRegs(lines, 2);
  assert.equal(res.found, true);
  assert.equal(res.intCount, 2, 'both x0 and x1 before cast must be counted');
});

test('makeInstruction preserves rawBytes', () => {
  const raw = new Uint8Array([0x55, 0x48, 0x89, 0xe5]);
  const insn = makeInstruction({ addr: 0x1000n, mn: 'push', ops: 'rbp', size: 4, rawBytes: raw });
  assert.ok(insn.rawBytes instanceof Uint8Array);
  assert.deepEqual([...insn.rawBytes], [0x55, 0x48, 0x89, 0xe5]);
});
