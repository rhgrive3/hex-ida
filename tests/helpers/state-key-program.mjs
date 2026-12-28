/* A tiny ARM64 program builder for the state-key tests.
 *
 * It emits real instruction words for the shapes a compiler leaves behind when
 * a program saves its state: read a field, build or load a short key, call a
 * helper. All addresses, field offsets and keys are chosen by the test. */

export const TEXT = 0x100000000n, STATE = 0x100400000n, TEXTS = 0x100800000n;
export const REGIONS = Object.freeze([
  { id:'text', segment:'__TEXT', section:'__text', vmAddr:TEXT, size:0x400000n, exec:true, fileOffset:0n },
  { id:'bss', segment:'__DATA', section:'__bss', vmAddr:STATE, size:0n, declaredSize:0x10000n, zerofill:true, exec:false },
  { id:'str', segment:'__TEXT', section:'__cstring', vmAddr:TEXTS, size:0x10000n, cstrings:true, exec:false },
]);

const page = (at, to) => Number((to >> 12n) - (at >> 12n)) & 0x1fffff;
export const op = {
  adrp:(d, target) => (at) => {
    const imm = page(at, target);
    return (0x90000000 | (imm & 3) << 29 | (imm >>> 2) << 5 | d) >>> 0;
  },
  add:(d, n, imm) => (0x91000000 | imm << 10 | n << 5 | d) >>> 0,
  addw:(d, n, imm) => (0x11000000 | imm << 10 | n << 5 | d) >>> 0,
  subSp:(imm) => (0xd1000000 | imm << 10 | 31 << 5 | 31) >>> 0,
  addSp:(imm) => (0x91000000 | imm << 10 | 31 << 5 | 31) >>> 0,
  movz:(d, imm, shift = 0) => (0xd2800000 | (shift / 16) << 21 | imm << 5 | d) >>> 0,
  movk:(d, imm, shift = 0) => (0xf2800000 | (shift / 16) << 21 | imm << 5 | d) >>> 0,
  movw:(d, imm) => (0x52800000 | imm << 5 | d) >>> 0,
  mov:(d, m) => (0xaa0003e0 | m << 16 | d) >>> 0,
  ldrw:(t, n, off) => (0xb9400000 | (off / 4) << 10 | n << 5 | t) >>> 0,
  strw:(t, n, off) => (0xb9000000 | (off / 4) << 10 | n << 5 | t) >>> 0,
  ldr:(t, n, off) => (0xf9400000 | (off / 8) << 10 | n << 5 | t) >>> 0,
  str:(t, n, off) => (0xf9000000 | (off / 8) << 10 | n << 5 | t) >>> 0,
  strb:(t, n, off) => (0x39000000 | off << 10 | n << 5 | t) >>> 0,
  ldrs:(t, n, off) => (0xbd400000 | (off / 4) << 10 | n << 5 | t) >>> 0,
  strs:(t, n, off) => (0xbd000000 | (off / 4) << 10 | n << 5 | t) >>> 0,
  fsub:(d, n, m) => (0x1e203800 | m << 16 | n << 5 | d) >>> 0,
  fcmp0:(n) => (0x1e202008 | n << 5) >>> 0,
  bl:(name) => (at, address) => (0x94000000 | Number((address(name) - at) >> 2n) & 0x03ffffff) >>> 0,
  cbz:(t, words) => (0xb4000000 | words << 5 | t) >>> 0,
  ret:0xd65f03c0, nop:0xd503201f,
};

/** A std::string key built in registers, as libc++ lays it out inline. */
export function inlineKey(text) {
  const bytes = new TextEncoder().encode(text), code = [];
  for (let from = 0; from < text.length; from += 8) {
    const half = i => (bytes[from + i] || 0) | (bytes[from + i + 1] || 0) << 8;
    code.push(op.movz(10, half(0)), op.movk(10, half(2), 16), op.movk(10, half(4), 32), op.movk(10, half(6), 48),
      op.str(10, 31, 0x10 + from));
  }
  return [...code, op.movw(11, text.length), op.strb(11, 31, 0x27), op.add(0, 31, 0x10)];
}

export class Program {
  constructor() { this.list = []; this.strings = []; this.next = TEXTS; }
  fn(name, ...code) { this.list.push({ name, code:code.flat(9) }); return this; }
  text(value) {
    const known = this.strings.find(s => s.text === value);
    if (known) return known.addr;
    const addr = this.next;
    this.strings.push({ addr, text:value });
    this.next += BigInt(value.length + 1);
    return addr;
  }
  literalKey(text) {
    const addr = this.text(text);
    return [op.adrp(0, addr), op.add(0, 0, Number(addr & 4095n))];
  }
  field(offset, base = STATE) { return [op.adrp(8, base), op.add(8, 8, Number(base & 4095n)), op.ldrw(9, 8, offset)]; }
  /** Read each field, name it, hand both to a helper. */
  saver(name, pairs, { literal = false } = {}) {
    return this.fn(name, op.subSp(0x40), pairs.map(([key, offset]) => [
      this.field(offset), literal ? this.literalKey(key) : inlineKey(key), op.bl('helper'),
    ]), op.addSp(0x40), op.ret);
  }
  bump(name, ...offsets) {
    return this.fn(name, offsets.map(o => [this.field(o), op.addw(9, 9, 1), op.strw(9, 8, o)]), op.ret);
  }
  store(name, ...offsets) {
    return this.fn(name, op.adrp(8, STATE), offsets.map(o => op.strw(1, 8, o)), op.ret);
  }
  clear(name, ...offsets) {
    return this.fn(name, op.adrp(8, STATE), offsets.map(o => op.strw(31, 8, o)), op.ret);
  }
  read(name, ...offsets) { return this.fn(name, offsets.map(o => this.field(o)), op.ret); }
  build() {
    const at = new Map();
    let words = 0;
    for (const f of this.list) { at.set(f.name, TEXT + BigInt(words * 4)); words += f.code.length; }
    const code = new Uint8Array(words * 4), view = new DataView(code.buffer);
    let i = 0;
    for (const f of this.list) for (const word of f.code) {
      const here = TEXT + BigInt(i * 4);
      view.setUint32(4 * i++, typeof word === 'function' ? word(here, name => at.get(name)) : word, true);
    }
    const funcs = BigUint64Array.from(at.values());
    const names = new Map([...at].map(([name, addr]) => [addr, name]));
    return {
      at, name:addr => names.get(addr), codeBytes:code, textVa:TEXT, regions:REGIONS.slice(), strings:this.strings.slice(),
      symbols:{ funcs, functionCount:funcs.length, gen:1 },
    };
  }
}

export const helper = p => p.fn('helper', op.nop, op.ret);
/** Three unrelated saved fields: the smallest saver the engine accepts. */
export const FILLER = [['alpha', 0x100], ['beta', 0x120], ['gamma', 0x140]];
