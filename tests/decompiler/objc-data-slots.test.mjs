// REG-OBJC-SLOT-NAMES: pseudocode read `[global_10291F370 stringWithUTF8String:…]`
// and `NSLog(&global_1027620F0)` for `[NSString …]` and `NSLog(@"…")`.
import assert from 'node:assert/strict';
import test from 'node:test';
import { loadDataSlots, loadSlotCommentsForApp, nameDataSlots } from '../../js/decompiler/data-slots.js';
import { buildObjcImage } from '../helpers/objc-macho-image.mjs';

const hex = (a) => a.toString(16).toUpperCase();
async function slotsOf(image) {
  const slots = await loadDataSlots(new Blob([image.bytes]), 0, new Set(Object.values(image.address)));
  return Object.fromEntries(Object.entries(image.address).map(([k, a]) => [k, slots.get(a) ? `${slots.get(a).kind} ${slots.get(a).name}` : null]));
}

test('slots are named from their section and exact fixup', async () => {
  assert.deepEqual(await slotsOf(buildObjcImage()), {
    cfAscii: 'cfstring URL "%@"\n',
    cfUtf16: 'cfstring 設定😀',
    cfLatin: null, // 8-bit flag with a byte outside ASCII
    cfLone: null, // unpaired surrogate
    cfShort: null, // length 8 of a 9-character string
    nsString: 'class NSString',
    local: 'class AppDelegate',
    notClass: null, // bound to a symbol that is not a class
    fileManager: 'class NSFileManager',
    superLocal: 'class AppDelegate',
    superMeta: 'metaclass AppDelegate',
    sel: 'selector openURL:options:',
    selBad: null,
    classObject: null, metaObject: null, ro: null, roMeta: null,
  });
});

test('nothing is named when the fixup does not prove it', async () => {
  // The raw word of a bind, stored off the chain, is only data.
  const offChain = await slotsOf(buildObjcImage({ mutate: (fixups, words, slot) => {
    fixups.delete(slot.nsString);
    words.set(slot.nsString, (1n << 63n) | 0n);
  } }));
  assert.equal(offChain.nsString, null);
  assert.equal(offChain.local, 'class AppDelegate');
  const pointerAddend = await slotsOf(buildObjcImage({ mutate: (fixups, words, slot) => fixups.set(slot.nsString, { bind: 0, addend: 8 }) }));
  assert.equal(pointerAddend.nsString, null);
  const importAddend = await slotsOf(buildObjcImage({ importAddends: [16, 0, 0, 0] }));
  assert.equal(importAddend.nsString, null);
  assert.equal(importAddend.fileManager, 'class NSFileManager');
  const wrongIsa = await slotsOf(buildObjcImage({ mutate: (fixups, words, slot) => fixups.set(slot.cfAscii, { bind: 0 }) }));
  assert.equal(wrongIsa.cfAscii, null);
  const longLength = await slotsOf(buildObjcImage({ mutate: (fixups, words, slot) => words.set(slot.cfAscii + 24, 10) }));
  assert.equal(longLength.cfAscii, null);
  const otherFlags = await slotsOf(buildObjcImage({ mutate: (fixups, words, slot) => words.set(slot.cfAscii + 8, 0x7c9) }));
  assert.equal(otherFlags.cfAscii, null);
});

test('an image without chained fixups names local slots only', async () => {
  const names = await slotsOf(buildObjcImage({ chained: false }));
  assert.equal(names.local, 'class AppDelegate');
  assert.equal(names.sel, 'selector openURL:options:');
  assert.equal(names.nsString, null);
  assert.equal(names.cfAscii, null);
});

const N = 0x10291F370n, F = 0x10291F5D0n, S = 0x1027620F0n, Q = 0x1028F1500n, M = 0x102924650n;
const SLOTS = new Map([
  [N, { kind: 'class', name: 'NSString', address: N }],
  [F, { kind: 'class', name: 'NSFileManager', address: F }],
  [S, { kind: 'cfstring', name: 'Error "%@"', address: S }],
  [Q, { kind: 'selector', name: 'init', address: Q }],
  [M, { kind: 'metaclass', name: 'Foo', address: M }],
]);
const one = (text) => nameDataSlots([text], SLOTS).lines[0];

test('a messaged class, a class value, a string and a selector each read as source', () => {
  for (const [from, to] of [
    [`t17 = [global_${hex(N)} stringWithUTF8String:a1];`, 't17 = [NSString stringWithUTF8String:a1];'],
    [`v11 = [([global_${hex(F)} defaultManager]) path];`, 'v11 = [([NSFileManager defaultManager]) path];'],
    [`return [global_${hex(N)} string];`, 'return [NSString string];'],
    [`x = [objc_alloc(global_${hex(N)}) init];`, 'x = [objc_alloc(&OBJC_CLASS___NSString) init];'],
    [`if ( v1 == global_${hex(N)} )`, 'if ( v1 == &OBJC_CLASS___NSString )'],
    [`stack_buf[1] = global_${hex(M)};`, 'stack_buf[1] = &OBJC_METACLASS___Foo;'],
    [`NSLog(&global_${hex(S)});`, 'NSLog(@"Error \\"%@\\"");'],
    [`v = (unsigned __int64)&global_${hex(S)};`, 'v = (unsigned __int64)@"Error \\"%@\\"";'],
    [`objc_msgSendSuper2(buf, global_${hex(Q)});`, 'objc_msgSendSuper2(buf, @selector(init));'],
  ]) assert.equal(one(from), to);
});

test('other uses of a slot keep its address name', () => {
  for (const text of [
    `v1 = &global_${hex(N)};`, // the slot, not the class in it
    `global_${hex(N)} = v1;`, // a store changes the slot
    `global_${hex(N)} += 8;`,
    `++global_${hex(N)};`,
    `v1 = global_${hex(S)};`, // the string object's isa
    `v1 = &global_${hex(S)} + 8;`,
    `v1 = global_1234567;`,
    `puts("global_${hex(N)}"); // global_${hex(N)}`,
  ]) assert.equal(one(text), text);
  // An index is not a message.
  assert.equal(one(`v1 = table[global_${hex(N)} & 7];`), 'v1 = table[&OBJC_CLASS___NSString & 7];');
  const block = ['/* before', `[global_${hex(N)} string]`, `*/ [global_${hex(N)} string];`];
  assert.deepEqual(nameDataSlots(block, SLOTS).lines, [block[0], block[1], '*/ [NSString string];']);
});

test('raw definitions give way to what the name stands for, unless still used', () => {
  const line = (text, kind = 'stmt') => ({ kind, indent: 0, text });
  const before = [
    line(`static uint64 global_${hex(N)} = 0x8010000000000a14ULL;`),
    line(`static uint64 __hex_global_${hex(F)}_backing = 0;`),
    line(`static uint64 global_${hex(F)} = (uintptr_t)&__hex_global_${hex(F)}_backing;`),
    line(`static uint64 __hex_global_${hex(S)}_buf[4] = { 0x1ULL, 0x7c8ULL };`),
    line(`#define global_${hex(S)} (__hex_global_${hex(S)}_buf[0])`),
    line('static uint64 global_1022D4918 = 1;'),
  ];
  const body = [line('void f(void)', 'sig'), line(`v2 = global_${hex(N)};`), line(`[global_${hex(F)} defaultManager];`), line(`NSLog(&global_${hex(S)});`)];
  const { lines, tokens, literals } = nameDataSlots([...before, ...body], SLOTS);
  assert.deepEqual(lines.map((l) => l.text), [
    `extern struct objc_class OBJC_CLASS___NSString; // class reference at 0x${hex(N)}`,
    `@class NSFileManager; // class reference at 0x${hex(F)}`,
    'static uint64 global_1022D4918 = 1;',
    'void f(void)', 'v2 = &OBJC_CLASS___NSString;', '[NSFileManager defaultManager];', 'NSLog(@"Error \\"%@\\"");',
  ]);
  assert.deepEqual([...tokens], [['OBJC_CLASS___NSString', N], ['NSFileManager', F]]);
  assert.deepEqual([...literals], [['"Error \\"%@\\""', S]]);
  // Another alias into the same buffer keeps it defined.
  const alias = line(`#define global_1027620F8 (__hex_global_${hex(S)}_buf[1])`);
  const kept = nameDataSlots([...before, alias, ...body], SLOTS).lines.map((l) => l.text);
  assert.ok(kept.includes(before[3].text) && kept.includes(before[4].text) && kept.includes(alias.text));
});

test('instructions that load a slot say what it holds', async () => {
  const { bytes, address } = buildObjcImage();
  const app = { backend: { file: new Blob([bytes]) }, store: { get: (key) => (key === 'sliceIndex' ? 0 : null) } };
  const model = {
    instructions: [0, 1, 2, 3, 4].map((row) => ({ row, address: 0x1000n + BigInt(row * 4) })),
    addressRefs: [
      { row: 1, addr: address.nsString, load: true, value: { kind: 'loaded' } },
      { row: 2, addr: address.cfAscii, value: { kind: 'address' } },
      { row: 3, addr: address.nsString, value: { kind: 'address' } }, // the slot's own address
      { row: 4, addr: address.cfAscii, value: { kind: 'address', page: true } },
    ],
  };
  assert.deepEqual([...await loadSlotCommentsForApp(app, model)], [
    ['4100', 'class NSString'], ['4104', '@"URL \\"%@\\"\\n"'],
  ]);
});

test('#10170: duplicate class and super references cannot redirect clicks to a different slot', () => {
  const slots = new Map([[N, SLOTS.get(N)], [F, { ...SLOTS.get(N), address: F }]]);
  for (const form of ['[SLOT init]', 'objc_alloc(SLOT)']) {
    const lines = [N, F, N].map(addr => form.replace('SLOT', 'global_' + hex(addr)));
    const out = nameDataSlots(lines, slots);
    assert.equal(out.lines[1], lines[1]);
    assert.equal(out.lines[0], out.lines[2]);
    assert.notEqual(out.lines[0], lines[0]);
    assert.deepEqual([...out.tokens.values()], [N]);
  }
});
