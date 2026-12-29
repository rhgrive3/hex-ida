/**
 * A minimal arm64 Mach-O with one chained-fixup page (DYLD_CHAINED_PTR_64_OFFSET)
 * holding Objective-C class/selector references and CFStrings.
 */
export const BASE = 0x100000000n;
const DATA_VM = 0x4000;
const PAGE = 0x4000;
const enc = new TextEncoder();
const name16 = (s) => { const b = new Uint8Array(16); b.set(enc.encode(s)); return b; };

/**
 * `mutate(fixups, words, raw)` may edit the fixup list and the plain data words
 * before the image is written. `unwindPages` adds an __unwind_info section.
 */
export function buildObjcImage({ mutate = null, chained = true, classStubs = false, unwindPages = 0, importAddends = null, dataSegment = '__DATA', dataProt = 3, dataFlags = 0 } = {}) {
  const file = new Uint8Array(0x10000);
  const dv = new DataView(file.buffer);
  const imports = ['_OBJC_CLASS_$_NSString', '___CFConstantStringClassReference', '_OBJC_CLASS_$_NSFileManager', '_NSNotAClass'];

  const text = {}; // name -> [offset, size]
  let at = 0x1000;
  const put = (section, chunks) => {
    const start = at;
    const offsets = chunks.map((chunk) => { const o = at; file.set(chunk, at); at += chunk.length; return o; });
    text[section] = [start, at - start];
    at = (at + 15) & ~15;
    return offsets;
  };
  const z = (s) => enc.encode(s + '\0');
  const utf16 = (s) => { const b = new Uint8Array(s.length * 2 + 2); for (let i = 0; i < s.length; i++) { b[2 * i] = s.charCodeAt(i) & 255; b[2 * i + 1] = s.charCodeAt(i) >> 8; } return b; };
  const code = 0x800;
  for (let i = 0; i < 0x200; i++) dv.setUint32(code + i * 4, 0xd65f03c0, true);
  text.__text = [code, 0x800];
  const [selOpen, selBad] = put('__objc_methname', [z('openURL:options:'), z('not a selector')]);
  const [clsLocal] = put('__objc_classname', [z('AppDelegate')]);
  const [cstr, cstrLatin] = put('__cstring', [z('URL "%@"\n'), new Uint8Array([0x63, 0xe9, 0])]);
  const [ustr, ustrLone] = put('__ustring', [utf16('設定😀'), utf16('\ud83d!')]);
  if (unwindPages) {
    // Version 1, no common encodings or personalities; every page is a regular one.
    const start = at;
    const pagesAt = 28 + (unwindPages + 1) * 12;
    const v = (o, x) => dv.setUint32(start + o, x, true);
    v(0, 1); v(4, 28); v(8, 0); v(12, 28); v(16, 0); v(20, 28); v(24, unwindPages + 1);
    for (let p = 0; p <= unwindPages; p++) {
      v(28 + p * 12, code + p * 0x40);
      v(28 + p * 12 + 4, p < unwindPages ? pagesAt + p * 136 : 0);
      if (p === unwindPages) break;
      const o = pagesAt + p * 136;
      v(o, 2); dv.setUint16(start + o + 4, 8, true); dv.setUint16(start + o + 6, 16, true);
      for (let k = 0; k < 16; k++) { v(o + 8 + k * 8, code + p * 0x40 + k * 4); v(o + 12 + k * 8, 0x02000000); }
    }
    at = start + pagesAt + unwindPages * 136;
    text.__unwind_info = [start, at - start];
  }

  // __DATA, file offset == VM offset == 0x4000.
  const layout = { __cfstring: [0x4000, 5 * 32], __objc_classrefs: [0x4100, 32], __objc_superrefs: [0x4120, 16], __objc_selrefs: [0x4130, 16], __objc_data: [0x4200, 80], __objc_const: [0x4300, 144] };
  const slot = {
    cfAscii: 0x4000, cfUtf16: 0x4020, cfLatin: 0x4040, cfLone: 0x4060, cfShort: 0x4080,
    nsString: 0x4100, local: 0x4108, notClass: 0x4110, fileManager: 0x4118,
    superLocal: 0x4120, superMeta: 0x4128, sel: 0x4130, selBad: 0x4138,
    classObject: 0x4200, metaObject: 0x4228, ro: 0x4300, roMeta: 0x4348,
  };
  const fixups = new Map([
    ...[slot.cfAscii, slot.cfUtf16, slot.cfLatin, slot.cfLone, slot.cfShort].map((a) => [a, { bind: 1 }]),
    [slot.cfAscii + 16, { target: cstr }], [slot.cfUtf16 + 16, { target: ustr }],
    [slot.cfLatin + 16, { target: cstrLatin }], [slot.cfLone + 16, { target: ustrLone }], [slot.cfShort + 16, { target: cstr }],
    [slot.nsString, { bind: 0 }], [slot.local, { target: slot.classObject }], [slot.notClass, { bind: 3 }], [slot.fileManager, { bind: 2 }],
    [slot.superLocal, { target: slot.classObject }], [slot.superMeta, { target: slot.metaObject }],
    [slot.sel, { target: selOpen }], [slot.selBad, { target: selBad }],
    [slot.classObject + 0x20, { target: slot.ro }], [slot.metaObject + 0x20, { target: slot.roMeta }],
    [slot.ro + 0x18, { target: clsLocal }], [slot.roMeta + 0x18, { target: clsLocal }],
  ]);
  const words = new Map([
    [slot.cfAscii + 8, 0x7c8], [slot.cfAscii + 24, 9], [slot.cfUtf16 + 8, 0x7d0], [slot.cfUtf16 + 24, 4],
    [slot.cfLatin + 8, 0x7c8], [slot.cfLatin + 24, 2], [slot.cfLone + 8, 0x7d0], [slot.cfLone + 24, 2],
    [slot.cfShort + 8, 0x7c8], [slot.cfShort + 24, 8], [slot.ro, 0], [slot.roMeta, 1],
  ]);
  if (classStubs) {
    text.__objc_stubs = [0x2000, 0x200];
    layout.__got = [0x4400, 8];
    fixups.set(0x4400, {bind:imports.push('_objc_msgSend') - 1});
  }
  mutate?.(fixups, words, slot);
  for (const [a, v] of words) dv.setBigUint64(a, BigInt(v), true);
  const order = [...fixups.keys()].sort((a, b) => a - b);
  order.forEach((a, i) => {
    const f = fixups.get(a);
    if (!chained) { dv.setBigUint64(a, f.bind == null ? BASE + BigInt(f.target) : 0n, true); return; }
    const next = BigInt(i + 1 < order.length ? (order[i + 1] - a) / 4 : 0) << 51n;
    dv.setBigUint64(a, next | (f.bind == null ? BigInt(f.target) : (1n << 63n) | (BigInt(f.addend ?? 0) << 24n) | BigInt(f.bind)), true);
  });

  // LC_DYLD_CHAINED_FIXUPS payload.
  const link = 0x8000;
  const starts = 32;
  const importsAt = 80;
  const stride = importAddends ? 8 : 4;
  const symbolsAt = importsAt + imports.length * stride;
  [0, starts, importsAt, symbolsAt, imports.length, importAddends ? 2 : 1, 0].forEach((v, i) => dv.setUint32(link + i * 4, v, true));
  dv.setUint32(link + starts, 3, true);
  dv.setUint32(link + starts + 8, 16, true); // segment 1 = __DATA
  const seg = link + starts + 16;
  dv.setUint32(seg, 24, true); dv.setUint16(seg + 4, PAGE, true); dv.setUint16(seg + 6, 6, true);
  dv.setBigUint64(seg + 8, BigInt(DATA_VM), true); dv.setUint16(seg + 20, 1, true); dv.setUint16(seg + 22, order[0] - DATA_VM, true);
  let pool = 1;
  imports.forEach((name, i) => {
    dv.setUint32(link + importsAt + i * stride, (pool << 9) | 1, true);
    if (importAddends) dv.setInt32(link + importsAt + i * stride + 4, importAddends[i] ?? 0, true);
    file.set(z(name), link + symbolsAt + pool);
    pool += name.length + 1;
  });
  const linkSize = symbolsAt + pool;

  // Header and load commands.
  const cmds = [];
  const segment = (name, vm, vmsize, off, size, prot, sections, flags = 0) => {
    const c = new Uint8Array(72 + sections.length * 80); const d = new DataView(c.buffer);
    d.setUint32(0, 0x19, true); d.setUint32(4, c.length, true); c.set(name16(name), 8);
    d.setBigUint64(24, BASE + BigInt(vm), true); d.setBigUint64(32, BigInt(vmsize), true);
    d.setBigUint64(40, BigInt(off), true); d.setBigUint64(48, BigInt(size), true);
    d.setUint32(56, prot, true); d.setUint32(60, prot, true); d.setUint32(64, sections.length, true);
    d.setUint32(68, flags >>> 0, true);
    sections.forEach(([sname, [o, n]], i) => {
      const q = 72 + i * 80;
      c.set(name16(sname), q); c.set(name16(name), q + 16);
      d.setBigUint64(q + 32, BASE + BigInt(o), true); d.setBigUint64(q + 40, BigInt(n), true); d.setUint32(q + 48, o, true);
      if (sname === '__text') d.setUint32(q + 64, 0x80000400, true);
    });
    cmds.push(c);
  };
  segment('__TEXT', 0, PAGE, 0, PAGE, 5, Object.entries(text));
  segment(dataSegment, DATA_VM, PAGE, DATA_VM, PAGE, dataProt, Object.entries(layout), dataFlags);
  segment('__LINKEDIT', link, PAGE, link, linkSize, 1, []);
  const dylib = new Uint8Array(56); const dd = new DataView(dylib.buffer);
  dd.setUint32(0, 0xc, true); dd.setUint32(4, 56, true); dd.setUint32(8, 24, true); dylib.set(z('/usr/lib/libobjc.A.dylib'), 24);
  cmds.push(dylib);
  if (chained) {
    const c = new Uint8Array(16); const d = new DataView(c.buffer);
    d.setUint32(0, 0x80000034, true); d.setUint32(4, 16, true); d.setUint32(8, link, true); d.setUint32(12, linkSize, true);
    cmds.push(c);
  }
  const total = cmds.reduce((n, c) => n + c.length, 0);
  [0xfeedfacf, 0x0100000c, 0, 2, cmds.length, total, 0x200085, 0].forEach((v, i) => dv.setUint32(i * 4, v, true));
  let p = 32;
  for (const c of cmds) { file.set(c, p); p += c.length; }
  const address = Object.fromEntries(Object.entries(slot).map(([k, v]) => [k, BASE + BigInt(v)]));
  return { bytes: file.slice(0, link + linkSize), address };
}
