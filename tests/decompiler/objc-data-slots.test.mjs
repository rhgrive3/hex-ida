// REG-OBJC-SLOT-NAMES: pseudocode read `[global_10291F370 stringWithUTF8String:…]`
// and `NSLog(&global_1027620F0)` for `[NSString …]` and `NSLog(@"…")`.
import assert from 'node:assert/strict';
import test from 'node:test';
import { globalSlotLabels, loadDataSlots, loadDisplayDataForApp, loadSlotCommentsForApp, nameDataSlots } from '../../js/decompiler/data-slots.js';
import { wasmDecompileArm64Function } from '../../js/core/hex-engine-bridge.js';
import { formatCleanViewLines } from '../../js/decompiler/clean-view.js';
import { idaStyleLines } from '../../js/decompiler/ida-style.js';
import { BASE, buildObjcImage } from '../helpers/objc-macho-image.mjs';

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

// REG-OBJC-IR-SLOT: -[RootViewController viewDidLoad] at 0x1005B1C70
// showed *(_QWORD *)unk_102924708 despite the assembly resolving the slot.
// Use an equivalent pair of reads against the small, redistributable image.
test('IR global display names full-width class and selector reads with the same evidence as assembly', async () => {
  const { bytes, address } = buildObjcImage();
  const app = { backend: { file: new Blob([bytes]) } };
  const words = new Uint32Array([
    0xa9bf7bfd, 0x910003fd, // save x29/x30
    0x90000028, 0xf9408500, 0xf9409901, // adrp x8, DATA; ldr x0,[x8,#0x108]; ldr x1,[x8,#0x130]
    0x94000040, 0xa8c17bfd, 0xd65f03c0,
  ]);
  const out = wasmDecompileArm64Function({
    words, baseAddr: BASE + 0x800n, arch: 'arm64', funcName: 'f', globalDataDisplay: true,
  });
  const raw = structuredClone(out.lines);
  const { slots, stringAt } = await loadDisplayDataForApp(app, out.lines);
  const comments = await loadSlotCommentsForApp(app, {
    instructions: [2, 3].map((row) => ({ row, address: BASE + BigInt(row * 4) })),
    addressRefs: [address.local, address.sel].map((addr, i) => ({ row: i + 2, addr, load: true })),
  });
  assert.deepEqual([...comments.values()], ['class AppDelegate', 'selector openURL:options:']);
  assert.deepEqual([...slots.values()].map((s) => s.kind + ' ' + s.name).sort(), [...comments.values()]);
  const clean = formatCleanViewLines(out.lines, { hideTypedefPrelude: false, refineAppleSwift: true });
  const styled = idaStyleLines(clean.lines, { hideCompilePrelude: false, stringAt });
  for (const lines of [clean.lines, styled.lines]) {
    const named = nameDataSlots(lines, slots);
    const body = named.lines.slice(named.lines.findIndex((l) => l.kind === 'sig')).map((l) => l.text).join('\n');
    assert.match(body, /unk_100004108 \/\* initial class AppDelegate \*\//);
    assert.match(body, /\*\([^)]+\)selRef_openURL_options_\b/);
    assert.doesNotMatch(body, /\bunk_100004130\b/);
    assert.equal(named.tokens.get('unk_100004108'), address.local);
    assert.equal(named.tokens.get('selRef_openURL_options_'), address.sel);
    assert.deepEqual(named.lines.map((l) => l.text
      .replace(/ \/\* initial (?:class|selector) [\w:]+ \*\//g, '')
      .replace(/ \/\/ initial selector [\w:]+ at 0x[0-9A-F]+/g, '')
      .replace(/\bselRef_openURL_options_\b/g, 'unk_100004130')),
      lines.map((l) => l.text));
    assert.deepEqual(nameDataSlots(lines, slots), named);
  }
  assert.deepEqual(out.lines, raw);
  const aborted = AbortSignal.abort();
  assert.equal((await loadDisplayDataForApp(app, raw, { signal: aborted })).slots.size, 0);
});

test('IR slot display retains addresses for unsafe uses and preserves source metadata and comments', () => {
  const cls = `*(_QWORD *)unk_${hex(N)}`, sel = `*(uint64_t*)unk_${hex(Q)}`;
  const line = { kind: 'stmt', row: 7, addr: 0x1234n, text: `f("日本語", ${cls}, ${sel} /* unresolved stack arguments */);` };
  assert.deepEqual(nameDataSlots([line], SLOTS).lines, [
    { ...line, text: `f("日本語", ${cls} /* initial class NSString */, @selector(init) /* unresolved stack arguments */);` },
  ]);
  const other = [
    `v = unk_${hex(N)};`, `v = &${cls};`, `${cls} = v;`, `${cls} += 8;`, `++${cls};`,
    `v = *(uint32_t *)unk_${hex(N)};`, `v = *(double *)unk_${hex(N)};`,
    `v = *(uint64_t *)(unk_${hex(N)} + 8);`, `v = ${cls}[1];`, `v = ${cls} + 8;`,
    `v = *(uint64_t *)unk_${hex(S)};`, `v = *(uint64_t *)unk_1234;`,
    `puts("v = ${cls};"); // f(${sel})`, '/*', `v = ${cls};`, '*/',
  ];
  assert.deepEqual(nameDataSlots(other, SLOTS).lines, other);
  const dup = new Map([[N, SLOTS.get(N)], [F, { ...SLOTS.get(N), address: F }]]);
  const second = `v = *(_QWORD *)unk_${hex(F)};`;
  const named = nameDataSlots([`v = ${cls};`, second], dup);
  assert.deepEqual(named.lines, [`v = ${cls} /* initial class NSString */;`, second.replace(';', ' /* initial class NSString */;')]);
  assert.deepEqual([...named.tokens], [[`unk_${hex(N)}`, N], [`unk_${hex(F)}`, F]]);
});

test('IR slot names require an unshadowed address and a complete WASM scan', () => {
  const name = `unk_${hex(N)}`;
  const read = `v = *(_QWORD *)${name};`;
  for (const shadow of [{ kind: 'sig', text: `void f(void *${name})` }, { kind: 'decl', text: `void *${name};` }]) {
    assert.deepEqual(nameDataSlots([shadow, read], SLOTS).lines, [shadow, read]);
  }
  const init = { kind: 'decl', text: `unsigned __int64 ${read}` };
  assert.equal(nameDataSlots([init], SLOTS).lines[0].text, init.text.replace(';', ' /* initial class NSString */;'));
  const withNote = `v = *(_QWORD *) /* address */ ${name};`;
  assert.equal(one(withNote), withNote);
  const oversize = [read, ' '.repeat(128 * 1024) + read];
  const partial = nameDataSlots(oversize, SLOTS);
  assert.equal(partial.partial, true);
  assert.deepEqual(partial.lines, oversize);
  const old = globalThis.HEX_ENGINE;
  try {
    globalThis.HEX_ENGINE = 'js';
    const unavailable = nameDataSlots([read], SLOTS);
    assert.equal(unavailable.partial, true);
    assert.deepEqual(unavailable.lines, [read]);
  } finally {
    if (old === undefined) delete globalThis.HEX_ENGINE;
    else globalThis.HEX_ENGINE = old;
  }
});

// REG-OBJC-SLOT-WRITE: the fixup describes initial contents. A direct
// store, a pointer alias or a call can change them before the load.
test('writable class slot preserves the ARM64 store and later load, including a possible alias', async () => {
  const { bytes } = buildObjcImage();
  const app = { backend: { file: new Blob([bytes]) } };
  for (const store of [0xf9008500, 0xf9000020]) { // str x0,[x8,#0x108] or str x0,[x1]
    const out = wasmDecompileArm64Function({
      words: new Uint32Array([0x90000028, store, 0xf9408500, 0xd65f03c0]),
      baseAddr: BASE + 0x800n, arch: 'arm64', funcName: 'f', globalDataDisplay: true,
    });
    const { slots } = await loadDisplayDataForApp(app, out.lines);
    const styled = idaStyleLines(out.lines, { hideCompilePrelude: false });
    for (const lines of [out.lines, styled.lines]) {
      const before = lines.map((line) => line.text);
      const after = nameDataSlots(lines, slots).lines.map((line) => line.text);
      assert.ok(before.some((line) => line.endsWith(' = a1;')));
      assert.ok(before.some((line) => /^return \*\(.+\)unk_100004108;$/.test(line)));
      assert.deepEqual(after, before.map((line) => line.startsWith('return ')
        ? line.replace('unk_100004108;', 'unk_100004108 /* initial class AppDelegate */;') : line));
    }
    const legacy = ['global_100004108 = a1;', 'return global_100004108;'];
    assert.deepEqual(nameDataSlots(legacy, slots).lines,
      [legacy[0], 'return global_100004108 /* initial class AppDelegate */;']);
  }
});

// REG-SELREF-DISPLAY: read-only __DATA_CONST (SG_READ_ONLY) selector loads spell
// `@selector(...)` directly and drop unused extern declarations, whereas writable
// __DATA selector slots alpha-rename `unk_HEX` -> `selRef_<selector>` across
// declaration, store, and load without dropping memory-write semantics.
test('REG-SELREF-DISPLAY: read-only __DATA_CONST selector spells @selector directly and writable __DATA preserves store+load', async () => {
  const roImage = buildObjcImage({ dataSegment: '__DATA_CONST', dataFlags: 0x10 });
  const roApp = { backend: { file: new Blob([roImage.bytes]) } };
  const roOut = wasmDecompileArm64Function({
    words: new Uint32Array([0x90000028, 0xf9409900, 0xd65f03c0]), // adrp x8, DATA; ldr x0,[x8,#0x130]; ret
    baseAddr: BASE + 0x800n, arch: 'arm64', funcName: 'f', globalDataDisplay: true,
  });
  const { slots: roSlots } = await loadDisplayDataForApp(roApp, roOut.lines);
  assert.equal(roSlots.get(roImage.address.sel)?.name, 'openURL:options:');
  assert.equal(Boolean(roSlots.get(roImage.address.sel)?.initialOnly), false);
  const roNamed = nameDataSlots(roOut.lines, roSlots);
  const roText = roNamed.lines.map((l) => l.text).join('\n');
  assert.match(roText, /return @selector\(openURL:options:\);/);
  assert.doesNotMatch(roText, /extern unsigned char unk_100004130/);
  assert.doesNotMatch(roText, /\bunk_100004130\b/);

  // Writable __DATA selector with store + load must preserve BOTH store and load
  // under the alpha-renamed `selRef_openURL_options_` symbol (REG-OBJC-SLOT-WRITE).
  const rwImage = buildObjcImage();
  const rwApp = { backend: { file: new Blob([rwImage.bytes]) } };
  const rwOut = wasmDecompileArm64Function({
    words: new Uint32Array([0x90000028, 0xf9009900, 0xf9409900, 0xd65f03c0]), // str x0,[x8,#0x130]; ldr x0,[x8,#0x130]; ret
    baseAddr: BASE + 0x800n, arch: 'arm64', funcName: 'f', globalDataDisplay: true,
  });
  const { slots: rwSlots } = await loadDisplayDataForApp(rwApp, rwOut.lines);
  assert.equal(rwSlots.get(rwImage.address.sel)?.initialOnly, true);
  const rwNamed = nameDataSlots(rwOut.lines, rwSlots);
  const rwText = rwNamed.lines.map((l) => l.text).join('\n');
  assert.match(rwText, /extern unsigned char selRef_openURL_options_\[\]; \/\/ initial selector openURL:options: at 0x100004130/);
  assert.match(rwText, /\*\([^)]+\)selRef_openURL_options_ = a1;/);
  assert.match(rwText, /return \*\([^)]+\)selRef_openURL_options_;/);
  assert.doesNotMatch(rwText, /\bunk_100004130\b/);
  assert.equal(rwNamed.tokens.get('selRef_openURL_options_'), rwImage.address.sel);

  // Duplicate writable selector slots with identical selector names get distinct
  // symbols and distinct click navigation targets (#10170), and member access is untouched.
  const dupSelSlots = new Map([
    [Q, { kind: 'selector', name: 'init', address: Q, initialOnly: true }],
    [F, { kind: 'selector', name: 'init', address: F, initialOnly: true }],
  ]);
  const dupLines = [
    { kind: 'decl', text: `extern unsigned char unk_${hex(Q)}[];` },
    { kind: 'decl', text: `extern unsigned char unk_${hex(F)}[];` },
    { kind: 'sig', text: 'void f(void *obj)' },
    { kind: 'stmt', text: `a = *(_QWORD *)unk_${hex(Q)}; b = *(_QWORD *)unk_${hex(F)}; c = obj->unk_${hex(Q)};` },
  ];
  const dupNamed = nameDataSlots(dupLines, dupSelSlots);
  assert.equal(dupNamed.lines[3].text, `a = *(_QWORD *)selRef_init; b = *(_QWORD *)selRef_init_${hex(F)}; c = obj->unk_${hex(Q)};`);
  assert.equal(dupNamed.tokens.get('selRef_init'), Q);
  assert.equal(dupNamed.tokens.get(`selRef_init_${hex(F)}`), F);

  // globalSlotLabels also names __objc_selrefs slots in Explorer Data view.
  const labels = await globalSlotLabels(rwApp, [{ addr: rwImage.address.sel, named: false }]);
  assert.equal(labels.get(rwImage.address.sel), 'selector openURL:options:');
});

// REG-SELREF-BATCH: functions with >32 addressRefs before a __objc_selrefs load
// must still discover and prioritize selector slots within the 32-slot WASM cap.
test('REG-SELREF-BATCH: objcSlotsForDisplay finds selector slots after >32 non-selector addressRefs', async () => {
  const { objcSlotsForDisplay } = await import('../../js/analysis/query/app-adapter.js');
  const { bytes, address } = buildObjcImage();
  const app = { backend: { file: new Blob([bytes]) } };
  const fillerRefs = Array.from({ length: 48 }, (_, i) => ({
    row: i,
    addr: BASE + 0x1000n + BigInt(i * 8),
    load: true,
    value: { kind: 'address' },
  }));
  const model = {
    calls: [{ addr: BASE + 0x900n }],
    addressRefs: [
      ...fillerRefs,
      { row: 48, addr: address.cfAscii, load: false, value: { kind: 'address' } },
      { row: 49, addr: address.sel, load: true, value: { kind: 'address' } },
    ],
  };
  const resolved = await objcSlotsForDisplay(app, model, null);
  assert.ok(Array.isArray(resolved));
  assert.equal(resolved[0]?.kind, 'selector');
  assert.equal(resolved[0]?.address, address.sel);
  assert.equal(resolved[0]?.name, 'openURL:options:');
  assert.ok(resolved.some((slot) => slot.kind === 'cfstring' && slot.address === address.cfAscii));
});

test('REG-SELREF-MEMBER-GUARD: writable selector rename never touches struct fields across comments, newlines, or struct definitions', () => {
  const selSlots = new Map([
    [Q, { kind: 'selector', name: 'init', address: Q, initialOnly: true }],
  ]);
  const h = hex(Q);
  const lines = [
    { kind: 'decl', text: `extern unsigned char unk_${h}[];` },
    { kind: 'sig', text: 'void f(struct S *obj, struct S s)' },
    { kind: 'stmt', text: '{' },
    { kind: 'stmt', text: `  a = *(_QWORD *)unk_${h};` },
    { kind: 'stmt', text: `  if ((struct S *)obj) { a2 = *(_QWORD *)unk_${h}; }` },
    { kind: 'stmt', text: `  b = obj->unk_${h};` },
    { kind: 'stmt', text: `  c = obj->/* field note */unk_${h};` },
    { kind: 'stmt', text: `  d = s./* field note */unk_${h};` },
    { kind: 'stmt', text: '  e = obj->' },
    { kind: 'stmt', text: `    unk_${h};` },
    { kind: 'stmt', text: `  struct S { uint64_t unk_${h}; };` },
    { kind: 'stmt', text: '  struct M {' },
    { kind: 'stmt', text: `    uint64_t unk_${h};` },
    { kind: 'stmt', text: '  };' },
    { kind: 'stmt', text: '}' },
  ];
  const named = nameDataSlots(lines, selSlots);
  assert.equal(named.lines[0].text, `extern unsigned char selRef_init[]; // initial selector init at 0x${h}`);
  assert.equal(named.lines[3].text, '  a = *(_QWORD *)selRef_init;');
  assert.equal(named.lines[4].text, '  if ((struct S *)obj) { a2 = *(_QWORD *)selRef_init; }');
  assert.equal(named.lines[5].text, `  b = obj->unk_${h};`);
  assert.equal(named.lines[6].text, `  c = obj->/* field note */unk_${h};`);
  assert.equal(named.lines[7].text, `  d = s./* field note */unk_${h};`);
  assert.equal(named.lines[9].text, `    unk_${h};`);
  assert.equal(named.lines[10].text, `  struct S { uint64_t unk_${h}; };`);
  assert.deepEqual(named.lines.slice(11, 14).map(line => line.text), [
    '  struct M {',
    `    uint64_t unk_${h};`,
    '  };',
  ]);
  assert.equal(named.tokens.get('selRef_init'), Q);
});

test('REG-OBJC-CLASS-ALIAS Objective-C methods retain clickable live class and super references', async () => {
  const { bytes, address } = buildObjcImage();
  const slots = await loadDataSlots(new Blob([bytes]), 0, new Set([address.superLocal, address.local]));
  const a = 'unk_' + hex(address.superLocal);
  const b = 'unk_' + hex(address.local);
  const lines = [
    {kind:'decl', text:'extern unsigned char ' + a + '[];'},
    {kind:'decl', text:'extern unsigned char ' + b + '[];'},
    {kind:'sig', text:'void __AppDelegate_open_(id self, SEL _cmd)'},
    {kind:'stmt', text:'v1 = *(_QWORD *)' + a + ';'},
    {kind:'stmt', text:'v2 = *(uint64_t*)' + b + ';'},
    {kind:'stmt', text:'*(_QWORD *)' + a + ' = obj->' + b + ';'},
    {kind:'stmt', text:'puts("' + a + '");'},
  ];
  const named = nameDataSlots(lines, slots);
  assert.match(named.lines[0].text, /superRef_AppDelegate\[\]; \/\/ initial class AppDelegate/);
  assert.equal(named.lines[3].text, 'v1 = *(_QWORD *)superRef_AppDelegate;');
  assert.equal(named.lines[4].text, 'v2 = *(uint64_t*)classRef_AppDelegate;');
  assert.equal(named.lines[5].text, '*(_QWORD *)superRef_AppDelegate = obj->' + b + ';');
  assert.equal(named.lines[6].text, lines[6].text);
  assert.equal(named.tokens.get('superRef_AppDelegate'), address.superLocal);
  assert.equal(named.tokens.get('classRef_AppDelegate'), address.local);
});
