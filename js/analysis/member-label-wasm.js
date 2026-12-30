// @ts-check
import { StateKeyScan, rangesOf } from './state-key-wasm.js';
import { QUANTITIES, UNRELATED, UNRELATED_PAIRS } from './quantity-words.js';

/* Rank hints from labels shown, saved or loaded next to a field of an object.
 *
 * state-key-wasm.js covers fields at a known global address. This module covers
 * values inside objects: the engine records which offsets stand next to which
 * text and which functions change them (cpp/src/analysis/member_scan.cpp), and
 * joins the two per quantity (member_rank.cpp). JavaScript schedules whole
 * functions, resolves addresses to text through the string and section indexes
 * (which live here, so the engine cannot), and copies results. Around those
 * lookups it only collects: an object with two texts is dropped, and a function
 * keeps its strongest hint. Points and order are the engine's.
 * A row is a reason to look, not proof of what the field means. */

const HEADER = 64, WORKSPACE = 1024 * 1024; // kWorkspace in member_scan.cpp
const OFFSETS = 16384; // kOffsets
const ROW = 48, BIND = 32, WRITE = 32, TEXT = 24, HIT = 16, RESULT = 24;
const SHAPE = 16, LEAD = 16, HINT = 16, CALL = 16, CALLS = 65536, MAX_SHAPES = 400000, MAX_LEADS = 64;
const EDGE = 16, MAX_EDGES = 200000, CALLER = 8;
const PASS = 16, PASS_BATCH = 65536, PARAMETERS = 4, ROWS = 32768, BINDS = 16384;
const WINDOW = 2 * 1024 * 1024, MAX_WORDS = 16384;
const MAX_FUNCTIONS = 32768, MAX_WRITES = 120000, MAX_REFS = 1 << 20, MAX_PASSES = 1 << 20, MAX_TOTAL_BINDS = 16384;
const MAX_LABEL_FUNCTIONS = 4096;
const TEXT_BATCH = 8192, TEXT_BYTES = 1 << 20;
// REG-MEMBER-PASSES (tests/member-label-scan.test.mjs): one game passes a known
// object to 339,298 calls and has 122,120 member calls. At 200,000 and 100,000
// rows the later functions lost their object, and with it their field labels.
// Passed rows go to the engine in batches; only the table of functions must
// fit one: 400,000 rows of 16 bytes and a 1 MiB batch stay below 8 MiB.
const SCRATCH = 8 << 20, MAX_ROOT_ROWS = 400000;
const LABEL_POINTS = 55; // kPoints in member_rank.cpp
const NO_LABEL = 0xffffffff, NO_QUANTITY = 0xffffffff;
const MENTION = 16, CALLED = 16, MAX_NAMING = 32768, WRITERS = 4;
// Bits beside the site of a call: a negative amount, and an amount in a register that is not known.
const NEGATIVE = 0x80000000, UNKNOWN_AMOUNT = 0x40000000;
// Unlike a saved field, an object is often reached through a pointer slot.
const OBJECT_SECTION = /^(?:__data|__bss|__common|__const|__got|__auth_got|\.data|\.data\.rel\.ro|\.got|\.bss)$/;
const Tag = { write:1, text:2, inline:3, object:4, argument:5, passed:6, shape:7, edge:8 };

const pause = () => new Promise(resolve => setTimeout(resolve, 0)); // clock-ok: cooperative yield for cancellation
const encoder = new TextEncoder(), decoder = new TextDecoder();

class Rows {
  constructor(width) { this.width = width; this.count = 0; this.data = new Uint8Array(width * 1024); this.view = new DataView(this.data.buffer); }
  push() {
    if ((this.count + 1) * this.width > this.data.length) {
      const data = new Uint8Array(this.data.length * 2);
      data.set(this.data);
      this.data = data; this.view = new DataView(data.buffer);
    }
    return this.count++ * this.width;
  }
  bytes() { return this.data.subarray(0, this.count * this.width); }
}

export class MemberLabelIndex extends StateKeyScan {
  constructor(input) {
    super(input);
    this.ranges = rangesOf(input.regions, OBJECT_SECTION);
    this.writes = new Rows(WRITE);
    this.edges = new Rows(EDGE);
    this.counts = new Uint32Array(OFFSETS);
    this.writers = 0;
    /** Functions with the form of a value update, best first. No text is involved. */
    this.shapes = Object.freeze([]);
    this.forms = new Rows(SHAPE);
    /** Forms of a value kept XORed with a key: where both halves are. @type {Map<number, {parameter:number, offset:bigint, key:bigint, size:number, reversed:number, setter:boolean, place:boolean}>} */
    this.masks = new Map();
    /** How many functions call each function directly. */
    this.callers = new Uint32Array(0);
    /** @type {number[]} */ this.all = [];
    /** @type {any[]|null} */ this.spoken = null;
    /** @type {any[]|null} calls made by the functions in `spoken` */ this.spokenCalls = null;
    /** @type {Map<number, number>} text offset of a function -> its index */
    this.indexOf = new Map();
    // Global pointer held by each argument, as an index; 0 unset, 1 several.
    this.roots = new Uint32Array(0);
    /** @type {Map<number, number>} function -> row of `roots`, only where an object is passed */
    this.rootRows = new Map();
    this.rootAddresses = [0n, 0n];
    /** @type {string[]} */ this.texts = [];
    this.textIds = new Map();
    /** @type {Map<number, number>} address of a string or string object -> text id */
    this.addresses = new Map();
    /** @type {Map<number, number>} pointer slot -> pointee text id */
    this.pointees = new Map();
    /** @type {{function:number, site:number, address:number, indirect:boolean}[]} */ this.refs = [];
    /** @type {{function:number, site:number, text:number}[]} */ this.inlines = [];
    /** @type {Map<string, {text:number, weight:number, item:number, integer:number, real:number, key:number}[]>} */
    this.labels = new Map();
  }
  // REG-MEMBER-ADDRESS (tests/member-label-rank.test.mjs): addresses are map
  // keys here, and at 0xfffffff007004000 two of them can become one number.
  // The callers report the evidence as partial then.
  get usable() {
    return super.usable && this.ranges.every(v => v <= Number.MAX_SAFE_INTEGER) && this.address(this.size) <= Number.MAX_SAFE_INTEGER;
  }
  textId(text) {
    let id = this.textIds.get(text);
    if (id === undefined) { id = this.texts.length; this.texts.push(text); this.textIds.set(text, id); }
    return id;
  }
  // Every function in `list`, packed into engine batches of whole functions.
  async scan(op, list, tables, visit, signal = this.signal) {
    const { starts } = this;
    let partial = 0;
    for (let from = 0; from < list.length;) {
      if (from) await pause();
      signal?.throwIfAborted();
      const batch = [];
      let words = 0, at = from;
      for (; at < list.length && batch.length < MAX_FUNCTIONS; ++at) {
        const size = (this.end(list[at]) - starts[list[at]]) >>> 2;
        if (size > MAX_WORDS) { this.tooLarge(list[at]); continue; }
        if (batch.length && (words + size) * 4 > WINDOW) break;
        batch.push({ function:list[at], first:words, size, index:at });
        words += size;
      }
      if (!batch.length) { from = at; continue; }
      const done = this.engine(op, batch, words, tables(batch), visit);
      if (done == null) return false;
      partial += done.partial;
      from = done.next < batch.length ? batch[done.next].index : at;
    }
    this.gaps.partial = Math.max(this.gaps.partial, partial);
    return true;
  }
  engine(op, batch, words, { texts = [], inlines = [] }, visit) {
    const { starts, ranges, counts } = this;
    const capacity = [ROWS, BINDS, CALLS][op], record = [ROW, BIND, CALL][op];
    const functions = HEADER + ranges.byteLength, textAt = functions + batch.length * 16;
    const inlineAt = textAt + texts.length * TEXT, codeAt = inlineAt + inlines.length * 16;
    const outAt = codeAt + ((words * 4 + 7) & ~7), countAt = outAt + capacity * record;
    const bytes = countAt + (op ? 0 : OFFSETS * 4) + WORKSPACE;
    const result = this.batch('member_scan', 'hex_member_scan', bytes, (run, buffer, ptr) => {
      const data = new Uint32Array(buffer, ptr, HEADER / 4), view = new DataView(buffer, ptr, codeAt);
      data.fill(0);
      data.set([words, ranges.length / 3, batch.length, texts.length, inlines.length, capacity]);
      new BigUint64Array(buffer, ptr + HEADER, ranges.length).set(ranges);
      const code = new Uint8Array(buffer, ptr + codeAt, outAt - codeAt);
      code.fill(0, words * 4);
      batch.forEach((f, i) => {
        const at = functions + i * 16, start = starts[f.function];
        view.setUint32(at, f.first, true);
        view.setUint32(at + 4, f.first + f.size, true);
        view.setBigUint64(at + 8, this.address(start), true);
        code.set(this.bytes(start, f.size * 4), f.first * 4);
      });
      texts.forEach((t, i) => {
        const at = textAt + i * TEXT;
        view.setBigUint64(at, BigInt(t.address), true);
        view.setUint32(at + 8, t.label ? t.label.text : NO_LABEL, true);
        view.setFloat32(at + 12, t.label?.weight ?? 0, true);
        view.setInt8(at + 16, t.label?.item ?? -1);
        view.setInt8(at + 17, t.label?.integer ?? -1);
        view.setInt8(at + 18, t.label?.real ?? -1);
        view.setUint8(at + 19, t.label?.key ?? 0);
        view.setUint32(at + 20, Number(t.indirect), true);
      });
      inlines.forEach((t, i) => {
        const at = inlineAt + i * 16;
        view.setUint32(at, t.function, true);
        view.setUint32(at + 4, t.site, true);
        view.setUint32(at + 8, t.label ? t.label.text : NO_LABEL, true);
        view.setFloat32(at + 12, t.label?.weight ?? 0, true);
      });
      const count = run(ptr, bytes, op);
      if (count < 0 || count > capacity || data[8] !== count || !data[10] || data[10] > batch.length) return null;
      if (!op) {
        const used = new Uint32Array(buffer, ptr + countAt, OFFSETS);
        for (let i = 0; i < OFFSETS; ++i) counts[i] += used[i];
      }
      return { rows:new DataView(buffer.slice(ptr + outAt, ptr + outAt + count * record)), count, next:data[10], partial:data[11] };
    });
    if (!result) return null;
    if (result.partial) this.complete = false;
    for (let i = 0; i < result.count; ++i) visit(result.rows, i * record, batch);
    return result;
  }

  /** One pass over the program, independent of the question. */
  async build() {
    const passes = new Rows(PASS), rootIds = new Map(), { indexOf, forms } = this;
    this.starts.forEach((start, i) => indexOf.set(start, i));
    const textVa = Number(this.textVa), literals = new Map(), objects = new Map(), arguments_ = [];
    for (const s of this.strings || []) if (s?.addr != null && !s.oneOf && typeof s.text === 'string' && s.text.length >= 2) literals.set(Number(s.addr), s.text);
    const pointers = new Map();
    let lastWriter = -1;
    const all = this.all = Array.from(this.starts, (_, i) => i);
    const done = await this.scan(0, all, () => ({}), (view, at, batch) => {
      const fn = batch[view.getUint32(at, true)].function, tag = view.getUint8(at + 8);
      const place = Number(view.getBigUint64(at + 16, true)), length = view.getUint32(at + 12, true);
      if (tag === Tag.write) {
        if (this.writes.count >= MAX_WRITES) { this.dropRow(); return; }
        if (fn !== lastWriter) { ++this.writers; lastWriter = fn; }
        const to = this.writes.push(), out = this.writes.view;
        out.setBigUint64(to, view.getBigUint64(at + 16, true), true);
        out.setBigUint64(to + 8, view.getBigUint64(at + 24, true), true);
        out.setUint32(to + 16, fn, true);
        out.setUint32(to + 20, view.getUint32(at + 4, true), true);
        out.setUint32(to + 24, length, true);
        out.setUint32(to + 28, view.getUint8(at + 9) | view.getUint8(at + 10) << 8 | view.getUint8(at + 11) << 16 | view.getUint8(at + 32) << 24, true);
        return;
      }
      if (tag === Tag.shape) {
        if (forms.count >= MAX_SHAPES) { this.dropRow(); return; }
        const how = view.getUint8(at + 10), offset = view.getBigUint64(at + 16, true);
        const setter = !!view.getUint8(at + 34);
        if (how & 32) this.masks.set(forms.count, { setter, place:!!view.getUint8(at + 35), parameter:view.getUint8(at + 32), offset, key:offset + BigInt(view.getUint32(at + 28, true)), size:view.getUint8(at + 9), reversed:view.getUint8(at + 33) });
        const to = forms.push(), out = forms.view;
        out.setUint32(to, fn, true);
        out.setUint32(to + 4, view.getUint32(at + 4, true), true);
        out.setUint32(to + 8, view.getUint32(at + 24, true), true);
        // How the value changes, whether an argument is stored as it is, and whether it is a real number.
        out.setUint32(to + 12, how | (length ? 256 : 0) | (view.getUint8(at + 11) & 1 ? 512 : 0), true);
        return;
      }
      if (tag === Tag.edge) {
        const callee = indexOf.get(place - textVa);
        if (callee === undefined) return;
        if (this.edges.count >= MAX_EDGES) { this.dropRow(); return; }
        const to = this.edges.push(), out = this.edges.view;
        out.setUint32(to, fn, true);
        out.setUint32(to + 4, callee, true);
        out.setUint32(to + 8, length, true);
        out.setUint16(to + 12, view.getUint32(at + 4, true), true);
        out.setUint8(to + 14, view.getUint8(at + 9));
        out.setUint8(to + 15, view.getUint8(at + 10) << 1 | view.getUint8(at + 11));
        return;
      }
      if (tag === Tag.passed) {
        const callee = indexOf.get(place - textVa);
        if (callee === undefined) return;
        const added = Number(!this.rootRows.has(fn)) + Number(callee !== fn && !this.rootRows.has(callee));
        if (passes.count >= MAX_PASSES || this.rootRows.size + added > MAX_ROOT_ROWS) { this.dropRow(); return; }
        const address = view.getBigUint64(at + 24, true);
        let root = address ? rootIds.get(address) : 0;
        if (root === undefined) { root = this.rootAddresses.push(address) - 1; rootIds.set(address, root); }
        const to = passes.push(), out = passes.view;
        out.setUint32(to, this.rootRow(fn), true);
        out.setUint32(to + 4, this.rootRow(callee), true);
        out.setUint32(to + 8, root, true);
        out.setUint32(to + 12, view.getUint8(at + 9) | view.getUint8(at + 32) << 8, true);
        return;
      }
      if (this.refs.length + this.inlines.length + arguments_.length >= MAX_REFS) { this.dropRow(); return; }
      const inline = () => decoder.decode(new Uint8Array(view.buffer, at + 24, length));
      if (tag === Tag.text) {
        const text = literals.get(place);
        if (text === undefined) return;
        if (!this.addresses.has(place)) this.addresses.set(place, this.textId(text));
        this.refs.push({ function:fn, site:view.getUint32(at + 4, true), address:place, indirect:false });
      } else if (tag === Tag.inline) this.inlines.push({ function:fn, site:view.getUint32(at + 4, true), text:this.textId(inline()) });
      else if (tag === Tag.object) {
        const text = length ? inline() : literals.get(Number(view.getBigUint64(at + 24, true)));
        // T1-B6 (tests/pinpoint-3d-generic.test.mjs): *slot and &slot
        // have separate reuse histories even when their addresses coincide.
        const table = view.getUint8(at + 11) & 8 ? pointers : objects;
        if (text !== undefined) table.set(place, table.has(place) && table.get(place) !== text ? null : text);
      } else if (tag === Tag.argument) arguments_.push({ function:fn, site:view.getUint32(at + 4, true), address:place, indirect:!!(view.getUint8(at + 11) & 8) });
    });
    if (!done || !await this.countCallers(all)) return false;
    // libstdc++ keeps short text 16 bytes into the object, libc++ at its start.
    for (const [place, text] of objects) if (text !== null) for (const address of [place, place - 16]) {
      if (objects.has(address) && objects.get(address) !== text) continue;
      if (!this.addresses.has(address)) this.addresses.set(address, this.textId(text));
    }
    for (const [place, text] of pointers) if (text !== null) this.pointees.set(place, this.textId(text));
    for (const ref of arguments_) if ((ref.indirect ? this.pointees : this.addresses).has(ref.address)) this.refs.push(ref);
    this.refs.sort((a, b) => a.function - b.function || a.address - b.address);
    const cut = { any:false }, shapes = this.lead([], cut);
    if (!shapes) return false;
    if (cut.any) this.complete = false;
    this.shapes = shapes;
    return await this.resolve(passes) && await this.match();
  }

  /** Rank the update forms with both text hints and delegated writes. */
  lead(hints, cut = { any:false }) {
    const { forms } = this;
    const hintAt = 32 + forms.count * SHAPE;
    // REG-MEMBER-PASSES: 200,000 edges do not fit beside 400,000 forms.
    const fits = Math.max(0, Math.floor((SCRATCH - hintAt - MAX_LEADS * (LEAD + CALLER)) / EDGE));
    const edges = { count:Math.min(this.edges.count, fits) };
    if (edges.count < this.edges.count) { cut.any = true; this.gaps.rows = Math.max(this.gaps.rows, this.edges.count - edges.count); }
    // #10229 / REG-MEMBER-CONTEXT (tests/member-shape.test.mjs): at
    // 400,000 forms and 100,000 edges, a further 25,000 hints overflow
    // the 8 MiB batch. Keep the forms and edges, limiting just this query.
    const tail = MAX_LEADS * LEAD + edges.count * EDGE + (edges.count ? MAX_LEADS * CALLER : 0);
    const room = Math.floor((SCRATCH - hintAt - tail) / HINT);
    if (hints.length > room) { cut.any = true; hints = hints.slice(0, room); }
    const outAt = hintAt + hints.length * HINT, edgeAt = outAt + MAX_LEADS * LEAD;
    const callerAt = edgeAt + edges.count * EDGE, bytes = outAt + tail;
    const rows = this.batch('member_rank', 'hex_member_rank', bytes, (run, buffer, ptr) => {
      const data = new Uint32Array(buffer, ptr, 8), view = new DataView(buffer, ptr + hintAt, outAt - hintAt);
      data.fill(0);
      data.set([forms.count, MAX_LEADS, hints.length, edges.count]);
      new Uint8Array(buffer, ptr + 32, hintAt - 32).set(forms.bytes());
      hints.forEach((h, i) => {
        view.setUint32(i * HINT, h.function, true);
        view.setFloat32(i * HINT + 4, h.weight, true);
        view.setUint32(i * HINT + 8, h.kind, true);
        view.setUint32(i * HINT + 12, h.text, true);
      });
      new Uint8Array(buffer, ptr + edgeAt, callerAt - edgeAt).set(this.edges.data.subarray(0, edges.count * EDGE));
      const count = run(ptr, bytes, 3);
      if (count < 0 || count > MAX_LEADS || data[4] !== count || data[5] > count) return null;
      return { answer:(data[5] - 1) * LEAD,
        leads:new DataView(buffer.slice(ptr + outAt, ptr + outAt + count * LEAD)),
        callers:edges.count ? new DataView(buffer.slice(ptr + callerAt, ptr + callerAt + count * CALLER)) : null,
      };
    });
    if (!rows) return null;
    const out = [];
    const { leads, callers, answer } = rows;
    for (let i = 0; i < leads.byteLength; i += LEAD) {
      const at = leads.getUint32(i + 8, true) * SHAPE, writer = forms.view.getUint32(at, true), how = forms.view.getUint32(at + 12, true);
      const fn = callers?.getUint32(i / LEAD * CALLER, true) ?? writer;
      const word = callers?.getUint32(i / LEAD * CALLER + 4, true) ?? forms.view.getUint32(at + 4, true);
      const start = this.starts[fn], site = this.address(start + word * 4);
      const hint = hints[leads.getUint32(i + 12, true) - 1], mask = this.masks.get(at / SHAPE);
      out.push(Object.freeze({ addr:this.address(start), site, points:leads.getFloat64(i, true), how,
        detail:Object.freeze({ site, adds:!!(how & 1), subtracts:!!(how & 2), assigns:!!(how & 256),
          ...(i === answer ? { answers:true } : null),
          ...(mask ? { masked:mask } : null),
          ...(hint ? { text:this.texts[hint.text], where:hint.kind ? 'caller' : 'own' } : null),
          ...(fn === writer ? {} : { delegated:true, writer:this.address(this.starts[writer]) }) }) }));
    }
    return Object.freeze(out);
  }

  /**
   * Functions with the form of a value update for one question. Those that
   * name the quantity or are called by code that does come first, those that
   * callers tie to another quantity last; without any such text this is the
   * same list for every quantity. `fields` are the rows of rank() for the same
   * question. `detail.answers` marks the row that the engine takes for the answer.
   */
  async leads(quantities, signal = this.signal, cut = { any:false }, fields = null) {
    const { labels, label } = this.named(quantities, cut);
    if (!this.forms.count) return this.shapes;
    /** @type {Map<number, {function:number, kind:number, weight:number, text:number}>} */
    const own = new Map();
    const note = (fn, weight, text) => {
      if (!(own.get(fn)?.weight >= weight)) own.set(fn, { function:fn, kind:0, weight, text });
    };
    for (const ref of this.refs) { const l = label(ref); if (l) note(ref.function, l.weight, l.text); }
    for (const t of this.inlines) { const l = labels.get(t.text); if (l) note(t.function, l.weight, l.text); }
    this.spoken ??= this.mentions();
    const naming = new Set(this.spoken.map(m => m.function));
    if (naming.size > MAX_NAMING) cut.any = true;
    this.spokenCalls ??= await this.calls([...naming].slice(0, MAX_NAMING), [], signal);
    if (!this.spokenCalls) return null;
    const called = this.calledHints(labels, cut);
    if (!called) return null;
    const beside = (fields || []).map(row => ({ function:this.indexOf.get(Number(row.addr - this.textVa)), kind:3, weight:row.points / LABEL_POINTS, text:NO_LABEL }));
    if (!own.size && !called.length && !beside.length) return this.shapes;
    const rows = this.lead([...own.values(), ...called, ...beside].sort((a, b) => a.function - b.function || a.kind - b.kind), cut);
    return rows && await this.relays(rows, own, signal);
  }

  // Direct calls made by `list`, or only those of the functions `to`, with the register that holds the amount.
  async calls(list, to, signal = this.signal) {
    const textVa = Number(this.textVa), out = [];
    const texts = to.map(t => ({ address:Number(this.address(this.starts[t.function])), indirect:false,
      label:{ text:NO_LABEL, weight:0, item:t.amount < 8 ? t.amount : -1, integer:-1, real:-1, key:0 } })).sort((a, b) => a.address - b.address);
    const done = await this.scan(2, list, () => ({ texts }), (view, at, batch) => {
      const fn = batch[view.getUint32(at, true)].function, callee = this.indexOf.get(Number(view.getBigUint64(at + 8, true)) - textVa);
      if (callee !== undefined && callee !== fn) out.push({ function:fn, site:view.getUint32(at + 4, true), callee });
    }, signal);
    return done ? out : null;
  }
  async countCallers(all) {
    const textVa = Number(this.textVa), callers = new Uint32Array(all.length), last = new Uint32Array(all.length);
    this.callers = callers;
    return this.scan(2, all, () => ({}), (view, at, batch) => {
      const fn = batch[view.getUint32(at, true)].function, callee = this.indexOf.get(Number(view.getBigUint64(at + 8, true)) - textVa);
      if (callee === undefined || callee === fn || last[callee] === fn + 1) return;
      last[callee] = fn + 1; ++callers[callee];
    });
  }
  // Every text that names any quantity, with the function and the instruction that uses it.
  mentions() {
    const every = new Map([...this.labels.values()].flat().map(l => [l.text, l.weight])), out = [];
    const add = (fn, site, text) => { if (every.has(text)) out.push({ function:fn, site, text, weight:every.get(text) }); };
    for (const ref of this.refs) add(ref.function, ref.site, (ref.indirect ? this.pointees : this.addresses).get(ref.address));
    for (const t of this.inlines) add(t.function, t.site, t.text);
    return out.sort((a, b) => a.function - b.function || a.site - b.site);
  }
  // The words that callers lend to a function: the one asked for, or another quantity (REG-MEMBER-NEAREST).
  calledHints(labels, cut) {
    let calls = this.spokenCalls, mentions = this.spoken;
    if (!calls.length) return [];
    const room = Math.floor((SCRATCH - 32) / 16);
    if (mentions.length + calls.length * 2 > room) { cut.any = true; mentions = mentions.slice(0, room >> 1); calls = calls.slice(0, room >> 2); }
    const callAt = 32 + mentions.length * MENTION, outAt = callAt + calls.length * CALLED, bytes = outAt + calls.length * HINT;
    const rows = this.batch('member_rank', 'hex_member_rank', bytes, (run, buffer, ptr) => {
      const data = new Uint32Array(buffer, ptr, outAt / 4), weights = new Float32Array(buffer, ptr, callAt / 4);
      data.fill(0, 0, 8);
      data.set([mentions.length, calls.length, calls.length]);
      mentions.forEach((m, i) => { const to = 8 + i * 4; const l = labels.get(m.text); data.set([m.function, m.site, 0, l ? m.text : NO_LABEL], to); weights[to + 2] = l?.weight ?? m.weight; });
      calls.forEach((c, i) => data.set([c.function, c.site, c.callee, this.callers[c.callee]], callAt / 4 + i * 4));
      const count = run(ptr, bytes, 4);
      if (count < 0 || count > calls.length || data[4] !== count) return null;
      return new DataView(buffer.slice(ptr + outAt, ptr + outAt + count * HINT));
    });
    if (!rows) return null;
    return Array.from({ length:rows.byteLength / HINT }, (_, i) => ({ function:rows.getUint32(i * HINT, true), kind:rows.getUint32(i * HINT + 8, true),
      weight:rows.getFloat32(i * HINT + 4, true), text:rows.getUint32(i * HINT + 12, true) }));
  }
  /**
   * REG-MEMBER-GROWS (tests/member-masked-value.test.mjs): the functions that hand an
   * amount to one of the first writers found through a text. `own` are listed by that text.
   * The engine picks the writers, orders their calls and merges the list.
   */
  async relays(rows, own, signal) {
    const functions = rows.map(row => this.indexOf.get(Number(row.addr - this.textVa)));
    const writers = this.table(5, [rows.length], rows.map(({ detail, how }, i) => [this.callers[functions[i]], how,
      detail.where === 'caller' ? 2 : detail.where ? 1 : 0, Number(!!detail.delegated)]), WRITERS * 8, 2);
    if (!writers) return null;
    if (!writers.length) return rows;
    const leadOf = new Map(writers.map(([row]) => [functions[row], row]));
    const every = await this.calls(this.all, writers.map(([row, amount]) => ({ function:functions[row], amount })), signal);
    if (!every) return null;
    const points = new Float64Array(1), halves = new Uint32Array(points.buffer);
    const calls = every.map(c => [leadOf.get(c.callee), c.site, c.function, Number(own.has(c.function))]);
    const merged = this.table(6, [rows.length, calls.length, MAX_LEADS], [...rows.map((row, i) => {
      points[0] = row.points;
      return [...halves, functions[i], Number(!!row.detail.delegated)];
    }), ...calls], MAX_LEADS * 16, 4, calls);
    if (!merged) return null;
    const placed = calls.map(([lead, word, fn]) => {
      const { adds, subtracts } = rows[lead].detail, start = this.starts[fn], known = !(word & UNKNOWN_AMOUNT), negative = word >= NEGATIVE;
      return { lead, addr:this.address(start), site:this.address(start + (word % UNKNOWN_AMOUNT) * 4),
        adds:known && (negative ? subtracts : adds), subtracts:known && (negative ? adds : subtracts) };
    });
    return Object.freeze(merged.map(([low, high, lead, call]) => {
      halves.set([low, high]);
      if (call !== NO_LABEL) {
        const { addr, site, adds, subtracts, lead:from } = placed[call];
        return Object.freeze({ addr, site, points:points[0], detail:Object.freeze({ site, adds, subtracts, assigns:false,
          text:rows[from].detail.text, where:'caller', delegated:true, gives:true, writer:rows[from].addr }) });
      }
      const row = rows[lead];
      if (leadOf.get(functions[lead]) !== lead) return row;
      const callers = placed.filter(c => c.lead === lead).map(({ lead:_, ...c }) => Object.freeze(c));
      return Object.freeze({ ...row, detail:Object.freeze({ ...row.detail, callers:Object.freeze(callers) }) });
    }));
  }
  // One call of hex_member_rank with rows of four words. `inPlace`: input rows that the engine sorts, read back.
  table(op, header, rows, extra, width, inPlace = null) {
    const outAt = 32 + rows.length * 16, bytes = outAt + extra;
    if (bytes > SCRATCH) return null;
    return this.batch('member_rank', 'hex_member_rank', bytes, (run, buffer, ptr) => {
      const data = new Uint32Array(buffer, ptr, bytes / 4);
      data.fill(0);
      data.set(header);
      rows.forEach((row, i) => data.set(row, 8 + i * 4));
      const count = run(ptr, bytes, op);
      if (count < 0 || count * width * 4 > extra || data[4] !== count) return null;
      const read = (at, n) => Array.from({ length:n }, (_, i) => Array.from(data.subarray(at + i * width, at + (i + 1) * width)));
      if (inPlace) read(outAt / 4 - inPlace.length * 4, inPlace.length).forEach((row, i) => { inPlace[i] = row; });
      return read(outAt / 4, count);
    });
  }

  // Follow global pointers into the functions that receive them.
  async resolve(passes) {
    const functions = this.rootRows.size, cells = this.roots = new Uint32Array(functions * PARAMETERS);
    // A cell changes at most twice (unset, one object, several), so this ends.
    // Stopping early kept PLAYER for a function that ENEMY reaches in 7 steps.
    for (let changed = 1; changed;) {
      changed = 0;
      for (let from = 0; from < passes.count; from += PASS_BATCH) {
        await pause();
        this.signal?.throwIfAborted();
        const count = Math.min(PASS_BATCH, passes.count - from);
        const cellAt = 32 + count * PASS, bytes = cellAt + cells.byteLength;
        const done = this.batch('member_rank', 'hex_member_rank', bytes, (run, buffer, ptr) => {
          const data = new Uint32Array(buffer, ptr, 8), table = new Uint32Array(buffer, ptr + cellAt, cells.length);
          data.fill(0);
          data.set([count, functions]);
          new Uint8Array(buffer, ptr + 32, count * PASS).set(passes.data.subarray(from * PASS, (from + count) * PASS));
          table.set(cells);
          const moved = run(ptr, bytes, 2);
          if (moved < 0 || data[4] !== moved) return null;
          if (moved) cells.set(table);
          return { moved };
        });
        if (!done) return false;
        changed += done.moved;
      }
    }
    const { view, count } = this.writes;
    for (let i = 0; i < count; ++i) {
      const at = i * WRITE, parameter = view.getUint8(at + 31);
      if (parameter && !view.getBigUint64(at + 8, true)) view.setBigUint64(at + 8, this.rootOf(view.getUint32(at + 16, true), parameter), true);
    }
    return true;
  }
  // REG-MEMBER-ROOT-ROWS (tests/member-label-scan.test.mjs): a table over all
  // functions passed 8 MiB at 530,000 functions and stopped the overview.
  rootRow(fn) {
    let row = this.rootRows.get(fn);
    if (row === undefined) { row = this.rootRows.size; this.rootRows.set(fn, row); }
    return row;
  }
  rootOf(fn, parameter) {
    const row = this.rootRows.get(fn);
    return row === undefined ? 0n : this.rootAddresses[this.roots[row * PARAMETERS + parameter - 1]] ?? 0n;
  }

  // Which texts name which quantity.
  async match() {
    const terms = QUANTITIES.flatMap((q, i) => q.words.map(word => ({ quantity:i, bytes:encoder.encode(word) })))
      .concat([...UNRELATED, ...UNRELATED_PAIRS].map(word => ({ quantity:NO_QUANTITY, bytes:encoder.encode(word) })));
    for (const q of QUANTITIES) this.labels.set(q.id, []);
    for (let from = 0; from < this.texts.length;) {
      const rows = [];
      let size = terms.reduce((n, t) => n + t.bytes.length, 0), at = from;
      for (; at < this.texts.length && rows.length < TEXT_BATCH; ++at) {
        const text = this.texts[at];
        if (text.length > 400) continue;
        const bytes = encoder.encode(text);
        if (rows.length && size + bytes.length > TEXT_BYTES) break;
        rows.push({ id:at, bytes }); size += bytes.length;
      }
      from = at;
      if (!rows.length) continue;
      await pause();
      this.signal?.throwIfAborted();
      // REG-MEMBER-MANY (tests/member-label-rank.test.mjs): one status line,
      // "HP:%d MP:%d EXP:%d Gold:%d Food:%d", names five quantities. Room for
      // four stopped the whole overview.
      const capacity = rows.length * QUANTITIES.length, blobAt = 32 + terms.length * 12 + rows.length * 8;
      // The rows of 12 bytes need padding only through the blob, never inside.
      const outAt = blobAt + ((size + 7) & ~7), total = outAt + capacity * HIT;
      const hits = this.batch('member_rank', 'hex_member_rank', total, (run, buffer, ptr) => {
        const data = new Uint32Array(buffer, ptr, blobAt / 4), blob = new Uint8Array(buffer, ptr + blobAt, size);
        data.fill(0, 0, 8);
        data.set([rows.length, terms.length, size, capacity]);
        let to = 0, cell = 8;
        for (const t of terms) { data.set([to, t.bytes.length, t.quantity], cell); cell += 3; blob.set(t.bytes, to); to += t.bytes.length; }
        for (const t of rows) { data.set([to, t.bytes.length], cell); cell += 2; blob.set(t.bytes, to); to += t.bytes.length; }
        const count = run(ptr, total, 0);
        if (count < 0 || count > capacity || data[4] !== count) return null;
        return new DataView(buffer.slice(ptr + outAt, ptr + outAt + count * HIT));
      });
      if (!hits) return false;
      for (let i = 0; i < hits.byteLength; i += HIT) this.labels.get(QUANTITIES[hits.getUint32(i + 4, true)].id)?.push({
        text:rows[hits.getUint32(i, true)].id, weight:hits.getFloat32(i + 8, true), item:hits.getInt8(i + 12),
        integer:hits.getInt8(i + 13), real:hits.getInt8(i + 14), key:hits.getUint8(i + 15),
      });
    }
    return true;
  }

  /**
   * The texts that name a quantity and the functions that use them.
   * REG-MEMBER-CUT (tests/member-label-rank.test.mjs): 4,097 functions show
   * "gold". Marking the shared index for it made the next question, about hit
   * points, partial too. `cut.any` belongs to one question, `complete` to all.
   */
  named(quantities, cut) {
    const labels = new Map(), chosen = new Set();
    for (const id of quantities) for (const label of this.labels.get(id) ?? []) {
      if (!labels.has(label.text)) labels.set(label.text, label);
    }
    const label = ({ address, indirect }) => labels.get((indirect ? this.pointees : this.addresses).get(address) ?? -1);
    if (labels.size) {
      for (const ref of this.refs) if (label(ref)) chosen.add(ref.function);
      for (const t of this.inlines) if (labels.has(t.text)) chosen.add(t.function);
    }
    let functions = [...chosen].sort((a, b) => a - b);
    if (functions.length > MAX_LABEL_FUNCTIONS) { cut.any = true; functions = functions.slice(0, MAX_LABEL_FUNCTIONS); }
    return { functions, labels, label };
  }

  /** Functions that change a field standing next to a label of the quantity. */
  async rank(quantities, signal = this.signal, cut = { any:false }) {
    const { functions:list, labels, label } = this.named(quantities, cut);
    if (!list.length) return [];
    const refsOf = new Map(list.map(fn => [fn, /** @type {{addresses:{address:number, indirect:boolean}[], inlines:any[]}} */ ({ addresses:[], inlines:[] })]));
    for (const ref of this.refs) refsOf.get(ref.function)?.addresses.push(ref);
    for (const t of this.inlines) refsOf.get(t.function)?.inlines.push(t);
    const binds = new Rows(BIND);
    const done = await this.scan(1, list, batch => {
      const addresses = new Set(), pointers = new Set(), inlines = [];
      batch.forEach((f, i) => {
        const own = refsOf.get(f.function);
        for (const ref of own?.addresses ?? []) (ref.indirect ? pointers : addresses).add(ref.address);
        for (const t of own?.inlines ?? []) inlines.push({ function:i, site:t.site, label:labels.get(t.text) });
      });
      const texts = [addresses, pointers].flatMap((set, i) => Array.from(set, address => {
        const ref = { address, indirect:!!i };
        return { ...ref, label:label(ref) };
      }));
      texts.sort((a, b) => a.address - b.address || Number(a.indirect) - Number(b.indirect));
      return { texts, inlines };
    }, (view, at, batch) => {
      if (binds.count >= MAX_TOTAL_BINDS) { cut.any = true; return; }
      const to = binds.push();
      binds.data.set(new Uint8Array(view.buffer, at, BIND), to);
      const fn = batch[view.getUint32(at, true)].function, parameter = view.getUint8(at + 15);
      binds.view.setUint32(to, fn, true);
      if (!view.getUint8(at + 14) && parameter && !view.getBigUint64(at + 24, true))
        binds.view.setBigUint64(to + 24, this.rootOf(fn, parameter), true);
    }, signal);
    if (!done) return null;
    if (!binds.count) return [];
    const { writes, counts, edges } = this;
    // Keep the existing direct rows even at the 8 MiB scratch ceiling.
    const direct = this.writers + list.length;
    const bindAt = 32 + writes.count * WRITE, crowdAt = bindAt + binds.count * BIND, outAt = crowdAt + binds.count * 8;
    const base = outAt + direct * RESULT + OFFSETS * 4 + binds.count * 8;
    const room = Math.max(0, (8 << 20) - base - writes.count * 4);
    const edgeCount = Math.min(edges.count, Math.floor(room / (EDGE + RESULT)));
    if (edgeCount < edges.count) cut.any = true;
    const capacity = direct + Math.min(4096, edgeCount);
    const edgeAt = base + (capacity - direct) * RESULT;
    const bytes = edgeAt + edgeCount * EDGE + (edgeCount ? writes.count * 4 : 0);
    const rows = this.batch('member_rank', 'hex_member_rank', bytes, (run, buffer, ptr) => {
      const data = new Uint32Array(buffer, ptr, 8);
      data.fill(0);
      data.set([writes.count, binds.count, capacity, edgeCount]);
      new Uint8Array(buffer, ptr + edgeAt, edgeCount * EDGE).set(edges.data.subarray(0, edgeCount * EDGE));
      new Uint8Array(buffer, ptr + 32, bindAt - 32).set(writes.bytes());
      new Uint8Array(buffer, ptr + bindAt, crowdAt - bindAt).set(binds.bytes());
      new Uint32Array(buffer, ptr + outAt + capacity * RESULT, OFFSETS).set(counts);
      const count = run(ptr, bytes, 1);
      if (count < 0 || count > capacity || data[4] !== count) return null;
      if (data[5]) cut.any = true;
      return new DataView(buffer.slice(ptr + outAt, ptr + outAt + count * RESULT));
    });
    if (!rows) return null;
    const out = [];
    for (let i = 0; i < rows.byteLength; i += RESULT) {
      const start = this.starts[rows.getUint32(i + 8, true)], bind = rows.getUint32(i + 16, true) * BIND;
      out.push(Object.freeze({
        addr:this.address(start), site:this.address(start + rows.getUint32(i + 12, true) * 4), points:rows.getFloat64(i, true),
        label:this.texts[binds.view.getUint32(bind + 4, true)], keyed:rows.getUint32(i + 20, true) === 1, delegated:rows.getUint32(i + 20, true) === 2,
        reader:this.address(this.starts[binds.view.getUint32(bind, true)]),
      }));
    }
    return out;
  }
}

/**
 * The question-independent half of the evidence, or null when the input has no
 * code to scan or the (manual) engine is unavailable. `rank()` answers one
 * question from it.
 */
export async function collectFieldLabels(input) {
  const index = new MemberLabelIndex(input);
  return index.usable && await index.build() ? index : null;
}
