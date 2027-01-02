/**
 * REG-EVIDENCE-STRINGS: a question cited texts that the program never uses.
 *
 * The string index cuts __TEXT,__const at unprintable bytes. The evidence took
 * its rows as they are: "?通信エラー" (last byte of the float 1.0 + a text),
 * "maxCountdelay" (two cells of a table of short Swift strings), names behind a
 * number that the code loads, and runs of Rust strings. The texts must start where the program
 * points, in the engine and in the explicit JavaScript mode alike.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { compileGoal } from '../js/goalc.js';
import { evidenceStrings, packetRows, placeReferences, poolLengths, textsAt, words } from '../js/analysis/evidence-strings.js';
import { placeReferencesWasm, poolLengthsWasm, textsAtWasm, wordsWasm } from '../js/analysis/evidence-strings-wasm.js';
import { InvestigationService } from '../js/analysis/investigation-service.js';
import { extractCandidateReasons } from '../js/analysis/pinpoint-evidence-store.js';
import { runAutoBatch } from '../js/core/wasm-auto-batch.js';
import { clipAround } from '../js/format.js';
import { ProgramIndex } from '../js/program.js';
import { stringLookup } from '../js/role.js';
import { TEXT, op } from './helpers/state-key-program.mjs';

const BASE = 0x100900000n;
const utf8 = text => new TextEncoder().encode(text);
const CONST = { id:'const', segment:'__TEXT', section:'__const', vmAddr:BASE, fileOffset:0n };

/** First words, then second words of short Swift strings. */
function swiftTable(texts) {
  const out = new Uint8Array(texts.length * 16);
  texts.forEach((text, i) => {
    const bytes = utf8(text), cell = new Uint8Array(16);
    cell.set(bytes);
    cell[15] = (bytes.every(c => c < 0x80) ? 0xe0 : 0xa0) | bytes.length;
    out.set(cell.subarray(0, 8), i * 8);
    out.set(cell.subarray(8), (texts.length + i) * 8);
  });
  return out;
}

/** A __const section, its index rows (cut at unprintable bytes) and references to it. */
class Section {
  constructor(region = CONST) { this.bytes = []; this.refs = []; this.code = []; this.region = region; }
  put(...parts) {
    const at = this.bytes.length;
    for (const part of parts) this.bytes.push(...(typeof part === 'string' ? utf8(part) : part));
    return BASE + BigInt(at);
  }
  align(n = 8) { while (this.bytes.length % n) this.bytes.push(0); return this; }
  /** kind 0: address taken; 1: loaded by `word`. */
  use(address, kind = 0, word = 0xf9400000) {
    const site = TEXT + BigInt(this.code.length * 4);
    this.code.push(word);
    this.refs.push({ site, address, kind });
    return this;
  }
  build(wide = []) {
    const bytes = Uint8Array.from(this.bytes), region = { ...this.region, size:BigInt(bytes.length) }, rows = [];
    const text = part => { try { return new TextDecoder('utf-8', { fatal:true }).decode(part); } catch { return null; } };
    /** Bytes of the printable character at `i`, 0 if there is none. */
    const printable = i => [1, 2, 3, 4].find(n => /^[^\p{Cc}]$|^\n$/u.test(text(bytes.subarray(i, i + n)) ?? '')) ?? 0;
    for (let from = 0; from < bytes.length;) {
      let to = from;
      for (let n; to < bytes.length && (n = printable(to)); to += n);
      if (to - from >= 4) rows.push({ addr:BASE + BigInt(from), text:text(bytes.subarray(from, to)).replaceAll('\n', '\\n'), byteLength:to - from, region });
      from = to + 1;
    }
    for (const { at, units } of wide) rows.push({ addr:at, text:new TextDecoder('utf-16le').decode(bytes.subarray(Number(at - BASE), Number(at - BASE) + units * 2)), byteLength:units * 2, region });
    const scan = { refFrom:BigUint64Array.from(this.refs, r => r.site), refTo:BigUint64Array.from(this.refs, r => r.address),
      refKind:Uint8Array.from(this.refs, r => r.kind), refCount:this.refs.length };
    const code = new Uint8Array(Uint32Array.from(this.code).buffer);
    const read = async (address, length) => {
      const own = address >= BASE ? { data:bytes, at:Number(address - BASE) } : { data:code, at:Number(address - TEXT) };
      return own.at < own.data.length ? { bytes:own.data.slice(own.at, own.at + length), fileOffset:0n } : { found:false };
    };
    return { rows:Object.assign(rows, { complete:true, scannedRegions:1 }), scan, program:{ ...scan }, read, code, region };
  }
}
/** The same input through the engine and through the JavaScript mode. */
async function both({ rows, program, read }, options = {}) {
  const [engine, js] = await Promise.all([true, false].map(automatic =>
    evidenceStrings({ rows, program:{ ...program }, read, automatic, arm64:true, ...options })));
  assert.deepEqual(engine, js);
  return engine;
}
const at = (rows, address) => rows.filter(row => row.addr === address).map(row => row.text);
const floats = (...values) => new Uint8Array(Float32Array.from(values).buffer);

test('REG-EVIDENCE-STRINGS: a text starts where the program points, not at the number before it', async () => {
  const s = new Section(), first = s.put(floats(2, 1), '通信エラー\0');
  s.align(4);
  const line = s.put(floats(1), '所持コイン\nが足りない\0'), path = s.align(8).put('src/game/score.cc\0');
  const short = s.align(4).put(floats(1), 'HP\0\0');
  s.use(first + 8n).use(line + 4n).use(path).use(path + 9n).use(short + 4n);
  const input = s.build();
  assert.deepEqual(input.rows.map(r => r.text), ['?通信エラー', '?所持コイン\\nが足りない', 'src/game/score.cc'], 'index');
  const rows = await both(input);
  // A pointer into the middle of a text that is used as a whole leaves it whole.
  assert.deepEqual(rows.map(r => [r.text, r.addr, r.byteLength]), [
    ['通信エラー', first + 8n, 15], ['所持コイン\\nが足りない', line + 4n, 31], ['src/game/score.cc', path, 17]]);
  assert.equal(rows.complete, true);
  assert.equal(input.rows[0].text, '?通信エラー', 'the index keeps its rows');
});

test('REG-EVIDENCE-STRINGS: the cells of a table of short Swift strings are separate texts', async () => {
  const names = ['maxCount', 'delay', 'maxDuration', 'スコア', 'jitter', ''];
  const s = new Section(), table = s.put(swiftTable(names));
  const short = s.put(swiftTable(['banner', 'interstitial', 'rewarded']));
  const next = s.align().put('maxCountdelay\0');
  s.use(table).use(table + 48n).use(short).use(short + 24n).use(next);
  const input = s.build();
  assert.ok(at(input.rows, table)[0].startsWith('maxCountdelay'), 'index');
  const rows = await both(input);
  assert.deepEqual(at(rows, table), names.slice(0, 5));
  assert.deepEqual(at(rows, short), ['banner'], 'a first cell of up to seven bytes is a whole text');
  assert.deepEqual(at(rows, next), ['maxCountdelay'], 'a text that really is one text');
  // Nothing is left of the pieces at the borders of the cells.
  assert.deepEqual(rows.filter(r => r.addr < short).map(r => r.text), names.slice(0, 5));
  // The address belongs to all of them, so it names none.
  const lookup = stringLookup(rows);
  assert.equal(lookup(table), null);
  assert.equal(lookup(next).text, 'maxCountdelay');
});

test('REG-EVIDENCE-STRINGS: a load of a number does not use the name behind it, an inline copy uses the text', async () => {
  const LDR_S = 0xbd400000, LDR_D = 0xfd400000, LDR_Q = 0x3dc00000, LDRB = 0x39400000, LDR_X = 0xf9400000;
  const s = new Section(), number = s.put(floats(0.7), '35ScoreMovableEffect\0'), double = s.align().put([0x33, 0x33, 0x33, 0x33, 0x33, 0x33, 0x2a, 0x40], '15ScoreUpEffect\0');
  const byte = s.align().put('\n26ScoreWizard\0'), copy = s.align(16).put('Score is loading\0'), tail = s.align().put('ScoreBoard\0');
  s.use(number, 1, LDR_S).use(double, 1, LDR_D).use(byte, 1, LDRB).use(copy, 1, LDR_Q).use(tail, 1, LDR_X);
  const input = s.build();
  assert.equal(input.rows.length, 5);
  // The names stay strings of the file, at an address that no code uses.
  const rows = await both(input), used = rows.filter(r => s.refs.some(ref => ref.address >= r.addr && ref.address < r.addr + BigInt(r.byteLength)));
  assert.deepEqual(rows.map(r => r.text), ['35ScoreMovableEffect', '15ScoreUpEffect', '26ScoreWizard', 'Score is loading', 'ScoreBoard']);
  assert.deepEqual(used.map(r => r.text), ['Score is loading', 'ScoreBoard']);
  // Without an ARM64 instruction to look at, nothing is decided.
  assert.equal(await both(input, { arm64:false }), input.rows);
});

const ADD_X1 = 0x91000021, BL = 0x94000000, NOP = 0xd503201f, movz = (register, value) => (0x52800000 | value << 5 | register) >>> 0;

test('REG-EVIDENCE-STRINGS: Rust strings have lengths and no end marks', async () => {
  const s = new Section(), names = ['appName', 'domain', 'gameScore', 'レベル'], pool = s.put(names.join('') + 'scoreSavedsrc/lib.rs\0');
  // A C string with a number behind it in the call, and a pointer into it.
  const plain = s.align().put('gacha rate 100\0'), calls = (address, ...words) => { s.use(address, 0, ADD_X1); s.code.push(...words, BL, NOP, NOP, NOP, NOP); };
  let from = pool;
  s.code.push(NOP, NOP, NOP, NOP);
  for (const name of names) { const size = utf8(name).length; calls(from, movz(2, size)); from += BigInt(size); }
  calls(from);                                                      // no length: the end is not known
  // One of two texts: x2 gets the address of the other one before the numbers.
  calls(pool, 0x90000002, 0x91000042, movz(9, 7), movz(2, 13));
  calls(plain, movz(2, 5)); calls(plain + 6n, movz(2, 3));
  const input = s.build();
  assert.deepEqual(input.rows.map(r => r.text), [names.join('') + 'scoreSavedsrc/lib.rs', 'gacha rate 100'], 'index');
  const rows = await both(input);
  assert.deepEqual(rows.map(r => r.text), [...names, 'gacha rate 100']);
  assert.deepEqual(rows.slice(0, 4).map(r => [r.addr - pool, r.byteLength]), [[0n, 7], [7n, 6], [13n, 9], [22n, 9]]);
  assert.equal(await both(input, { arm64:false }), input.rows);
});

test('REG-EVIDENCE-SHORTEST: an address passed with two lengths has the text that all its users share', async () => {
  const s = new Section(), pool = s.put('gameScorelevel水\0');
  for (let i = 0; i < 4; ++i) s.code.push(NOP);
  for (const [offset, size] of [[0n, 4], [0n, 9], [9n, 5], [14n, 3]]) { s.use(pool + offset, 0, ADD_X1); s.code.push(movz(2, size), BL, NOP, NOP, NOP, NOP); }
  const rows = await both(s.build());
  assert.deepEqual(rows.map(r => [r.text, r.addr - pool]), [['game', 0n], ['level', 9n]], 'a single character is no evidence');
});

test('REG-EVIDENCE-STRINGS: engine and JavaScript mode agree on which bytes are a text', () => {
  const some = [utf8('水'), utf8('スコア'), utf8('ab'), utf8('a'), Uint8Array.of(), Uint8Array.of(0x61, 0xe3, 0x82), Uint8Array.of(0x61, 7, 0x61), utf8('a\n')];
  assert.deepEqual(words(some), [false, true, true, false, false, false, false, true]);
  const many = Array.from({ length:70000 }, (_, i) => some[i % some.length]), wide = Array.from({ length:12 }, () => new Uint8Array(500000).fill(0x61));
  for (const list of [some, many, wide, []]) assert.deepEqual(wordsWasm(list), words(list));
});

test('REG-EVIDENCE-STRINGS: engine and JavaScript mode agree on random uses of runs', () => {
  let seed = 5, known = 0;
  const next = n => (seed = Math.imul(seed ^ seed >>> 13, 0x5bd1e995) + 11 >>> 0) % n;
  const word = () => [() => movz(next(4), next(12)), () => (ADD_X1 & ~31 | next(4)) >>> 0, () => (0x90000000 | next(4)) >>> 0, () => BL, () => NOP, () => 0xd65f03c0, () => next(2 ** 32)][next(7)]();
  for (let round = 0; round < 600; ++round) {
    let end = BASE;
    const rows = Array.from({ length:1 + next(4) }, () => { const row = { address:end + BigInt(next(6)), length:2 + next(30) }; end = row.address + BigInt(row.length); return row; });
    const uses = rows.flatMap(row => Array.from({ length:next(8) }, () => row.address + BigInt(next(row.length)))).sort((a, b) => (a < b ? -1 : a > b ? 1 : 0))
      .map((target, i, all) => {
        const code = Uint32Array.from({ length:12 }, (_, k) => (k === 4 && next(8) ? ADD_X1 : word()));
        const own = rows.find(row => target < row.address + BigInt(row.length)), stop = next(2) ? all[i + 1] ?? target : own.address + BigInt(own.length);
        if (next(4)) code[next(2) ? 5 : 3] = movz(2, Number(stop - target));
        return { target, code };
      });
    const lengths = poolLengths(rows, uses);
    assert.deepEqual(poolLengthsWasm(rows, uses), lengths);
    known += lengths.filter(Boolean).length;
  }
  assert.ok(known > 100, `${known} lengths`);
  // More uses than one packet holds.
  const rows = Array.from({ length:3 }, (_, i) => ({ address:BASE + BigInt(i * 100000), length:80000 }));
  const uses = rows.flatMap(row => Array.from({ length:10000 }, (_, i) => ({ target:row.address + BigInt(i * 8), code:Uint32Array.of(0, 0, 0, 0, ADD_X1, movz(2, 8), BL, 0, 0, 0, 0, 0) })));
  const all = poolLengthsWasm(rows, uses);
  assert.ok(all.length === 30000 && all.every(n => n === 8));
});

test('REG-EVIDENCE-STRINGS: tables of numbers that read as UTF-16 are no text, real UTF-16 is', async () => {
  const wide = text => new Uint8Array(Uint16Array.from([...text, '\0'], c => c.charCodeAt(0)).buffer);
  const s = new Section(), data = s.put(wide('䀀È䈀䀀È䈀')), label = s.put(wide('スコアの確認')), later = s.put([0x2a, 0x30], wide('スコア表示'));
  s.use(data + 5n).use(label).use(later + 2n);
  const input = s.build([{ at:data, units:6 }, { at:label, units:6 }, { at:later, units:6 }]);
  input.rows = Object.assign(input.rows.filter(r => r.byteLength === 12), { complete:true });
  const rows = await both(input);
  assert.deepEqual(rows.map(r => [r.text, r.addr]), [['スコアの確認', label], ['スコア表示', later + 2n]]);
});

test('REG-EVIDENCE-STRINGS: rows of string sections, unused rows and unreadable rows stay', async () => {
  const s = new Section(), a = s.put(floats(1), 'score total\0');
  s.use(a + 4n);
  const input = s.build(), literal = { ...input.rows[0], region:{ ...CONST, section:'__cstring', cstrings:true } };
  for (const row of [literal, { ...input.rows[0], region:null }]) {
    const rows = [row];
    assert.equal(await both({ ...input, rows }), rows);
  }
  assert.equal(await both({ ...input, read:async () => ({ found:false }) }), input.rows);
  assert.equal(await both({ ...input, read:null }), input.rows);
  assert.equal(await both({ ...input, program:{ refFrom:[], refTo:[], refKind:[] } }), input.rows);
  // One result for every question about the same rows and program, a new one once the index has grown.
  const known = await evidenceStrings({ ...input, automatic:true });
  assert.equal(await evidenceStrings({ ...input, automatic:true, read:null }), input.rows);
  assert.equal(await evidenceStrings({ ...input, automatic:true }), known);
  input.rows.push({ ...literal, addr:1n });
  assert.equal((await evidenceStrings({ ...input, automatic:true })).length, 2);
});

test('REG-EVIDENCE-STRINGS-READ: a read that fails leaves its rows as they are and is tried again', async () => {
  const s = new Section(), a = s.put(floats(1), 'score total\0'), c = s.put(new Uint8Array(40000), floats(1), 'coins total\0') + 40000n;
  s.use(a + 4n).use(c + 4n);
  const input = s.build(), broken = Object.assign(new Error('disk'), { code:'EIO' });
  let failing = true;
  const read = async (address, length) => { if (failing && address >= c) throw broken; return input.read(address, length); };
  const list = automatic => evidenceStrings({ ...input, read, automatic, arm64:true });
  for (const automatic of [true, false]) {
    failing = true;
    assert.deepEqual((await list(automatic)).map(row => row.text), ['score total', '?coins total']);
    failing = false;
    assert.deepEqual((await list(automatic)).map(row => row.text), ['score total', 'coins total']);
    input.program = { ...input.program };
  }
  // A stopped or outdated request still ends.
  for (const error of [new DOMException('stop', 'AbortError'), Object.assign(new Error('stale'), { stale:true })])
    await assert.rejects(evidenceStrings({ ...input, program:{ ...input.program }, automatic:true, read:async () => { throw error; } }), error);
});

test('REG-EVIDENCE-STRINGS: a stopped request, a missing engine and a full packet', async () => {
  const s = new Section(), tables = [];
  for (let i = 0; i < 40; ++i) tables.push(s.put(swiftTable(Array.from({ length:250 }, (_, k) => `names${i}_${k}`))));
  for (const table of tables) s.use(table);
  const input = s.build();
  const rows = await both(input);                                    // 10,000 cells; one packet holds 8,192
  assert.equal(rows.length, 10000);
  assert.deepEqual(at(rows, tables[39]).slice(-1), ['names39_249']);
  await assert.rejects(evidenceStrings({ ...input, program:{ ...input.program }, automatic:true, check:() => { throw new DOMException('stop', 'AbortError'); } }), { name:'AbortError' });
  globalThis.HEX_ENGINE = 'js';
  try {
    await assert.rejects(evidenceStrings({ ...input, program:{ ...input.program }, automatic:true }), { code:'AUTO_WASM_REQUIRED' });
  } finally { delete globalThis.HEX_ENGINE; }
  // More rows and more places than one packet of 8 MB holds.
  const many = Array.from({ length:220000 }, (_, i) => ({ address:BASE + BigInt(i * 8), length:6 }));
  const refs = [many, BigUint64Array.of(BASE + 4n, BASE + 1759992n, BASE + 1759998n), Uint8Array.of(0, 1, 0), BigUint64Array.of(1n, 2n, 3n)];
  const placed = placeReferencesWasm(...refs);
  assert.deepEqual([placed.length, placed[0].first, placed[219999].loaded, placed[219999].first, placed[5].first], [220000, 4, 0, -1, -1]);
  assert.deepEqual(placed, placeReferences(...refs));
  const large = new Section(), size = 60000;
  for (let i = 0; i < size; ++i) large.use(large.align(4).put('?', 'score\0\0') + 1n);
  const short = large.build(), started = await evidenceStrings({ ...short, automatic:true });
  assert.ok(started.length === size && started.every(row => row.text === 'score'));
  for (const [op, n, m] of [[0, 1e6, 0], [1, 1, 8], [1, 2, 256], [2, 1, 64], [2, 1e6, 0], [2, 0, 1], [3, 1, 0], [3, 1, 4088], [3, 2000, 0], [4, 1, 0], [0, 0, 1]]) {
    assert.equal(runAutoBatch('test', 'hex_evidence_strings', 4096, (run, buffer, ptr) => {
      new Uint8Array(buffer, ptr, 4096).fill(0xff);
      return run(ptr, 4096, op, n, m);
    }), -1, `${op} ${n} ${m}`);
  }
});

test('REG-EVIDENCE-STRINGS: engine and JavaScript mode agree on random bytes', () => {
  let seed = 9;
  const next = n => (seed = Math.imul(seed ^ seed >>> 13, 0x5bd1e995) + 11 >>> 0) % n;
  const parts = [() => utf8('コイン'), () => utf8('score'), () => [0], () => [0, 0, 0], () => [next(256)], () => [next(256), next(256)],
    () => [0x3f], () => swiftTable(Array.from({ length:2 + next(4) }, () => 'aスbンc'.repeat(3).slice(next(5), 5 + next(3)))), () => [0xe3, 0x82]];
  const kinds = new Set();
  for (let round = 0; round < 400; ++round) {
    const body = Array.from({ length:4 + next(20) }, () => [...parts[next(parts.length)]()]).flat();
    while (body.length % 8) body.push(0);
    const table = body.length, bytes = Uint8Array.from([...body, ...swiftTable(['scoreMaximum', 'スコア', 'x'])]);
    const rows = [table, ...Array.from({ length:5 }, () => next(bytes.length))].sort((a, b) => a - b).map(from => ({ address:BASE + BigInt(from), length:2 + next(30) }))
      .filter(r => Number(r.address - BASE) + r.length <= bytes.length);
    if (!rows.length) continue;
    const refs = 1 + next(12), targets = BigUint64Array.from({ length:refs }, () => BASE + BigInt(next(3) ? next(bytes.length) : table));
    const kind = Uint8Array.from({ length:refs }, () => next(3)), sites = targets.map((_, i) => BigInt(i * 4));
    const hits = placeReferences(rows, targets, kind, sites);
    assert.deepEqual(placeReferencesWasm(rows, targets, kind, sites), hits);
    const places = rows.map((row, i) => ({ ...row, ...hits[i], window:bytes.subarray(Number(row.address - BASE)),
      unit:new DataView(bytes.buffer).getUint16(Number(row.address - BASE), next(2) > 0), code:next(2) ? 0xbd400000 : (seed ^ seed << 7) >>> 0 }));
    const decided = textsAt(places), engine = textsAtWasm(places);
    decided.forEach((d, i) => {
      kinds.add(d.kind);
      if (d.kind === 'keep' || d.kind === 'drop') assert.equal(engine[i].kind, d.kind); else assert.deepEqual(engine[i], d);
    });
  }
  assert.deepEqual([...kinds].sort(), ['drop', 'keep', 'table', 'utf-16be', 'utf-16le', 'utf-8']);
});

test('REG-EVIDENCE-STRINGS: a question cites the texts of the program in both modes', async () => {
  const s = new Section(), glued = s.put(floats(1), 'ガチャの確率を表示\0'), table = s.align().put(swiftTable(['gachaMaximum', 'gachaRate', 'x']));
  s.use(glued + 4n);
  for (let i = 0; i < 15; ++i) s.code.push(op.nop);
  s.use(table);
  for (let i = 0; i < 15; ++i) s.code.push(op.nop);
  // The second cell alone: eight bytes behind the start of a text of twelve.
  s.use(table + 8n);
  for (let i = 0; i < 15; ++i) s.code.push(op.nop);
  const { rows, scan, read, code, region } = s.build();
  const text = { id:'text', segment:'__TEXT', section:'__text', vmAddr:TEXT, size:BigInt(code.length), exec:true, fileOffset:0n };
  const regions = [text, region];
  const funcs = BigUint64Array.of(TEXT, TEXT + 64n, TEXT + 128n), start = a => (a >= TEXT ? TEXT + (a >= TEXT + 128n ? 128n : a >= TEXT + 64n ? 64n : 0n) : null);
  const symbols = { funcs, functionCount:3, gen:1, nameAt:() => null, functionStartAt:start,
    functionAt:a => (start(a) == null ? null : { start:start(a), end:start(a) + 64n }), functionRange:a => ({ start:start(a), end:start(a) + 64n }) };
  for (const mode of ['auto', 'js']) {
    globalThis.HEX_ENGINE = mode;
    try {
      const program = new ProgramIndex({ ...scan, regions:[text] }, symbols, text), blob = new Blob([code]);
      const service = new InvestigationService({
        backend:{ gen:1, file:{ size:blob.size, slice:(a, b) => blob.slice(a, b) }, readAt:read }, symbols, fields:null, program,
        ensureShapes:async () => null, imageBase:TEXT, codeRegion:() => text,
        store:{ get:key => ({ regions, sliceIndex:0, architecture:'arm64' })[key] ?? null },
        analysisQueries:{ snapshot:async () => ({ snapshotId:'synthetic' }), binaryInfo:async () => ({}) },
      });
      service.buildProgram = async () => program;
      service.collectStrings = async () => rows;
      const { ranked, context } = await service.investigate(compileGoal('ガチャ').goal, { budget:{ pinpoint:2 } });
      const cited = ranked.candidates.flatMap(c => (c.strings ?? []).map(x => `${'abc'[Number(c.addr - TEXT) / 64]} ${x.text ?? x}`));
      assert.ok(cited.includes('a ガチャの確率を表示') && cited.includes('b gachaMaximum') && cited.includes('b gachaRate'), `${mode}: ${cited}`);
      assert.ok(!cited.some(text => text.startsWith('c ')), `${mode}: ${cited}`);
      const all = JSON.stringify(ranked, (_, v) => (typeof v === 'bigint' ? String(v) : v));
      assert.doesNotMatch(all, /\?ガチャ|gachaMaximumgacha/, mode);
      assert.equal(context.strings, rows, 'the list of strings is the index');
    } finally { delete globalThis.HEX_ENGINE; }
  }
});

// REG-LONG-TEXT: ripgrep keeps the texts of Rust in one run of 84,082 characters.
// That row alone ended every automatic analysis with AUTO_WASM_REQUIRED.
test('REG-LONG-TEXT: a run too long for one engine row does not stop an automatic question', async () => {
  const s = new Section(), own = s.put(floats(1), 'coin total\0'), run = s.put('internal error: '.repeat(4200) + '\0');
  s.use(own + 4n);
  for (let i = 0; i < 15; ++i) s.code.push(op.nop);
  s.use(run);
  for (let i = 0; i < 15; ++i) s.code.push(op.nop);
  const { rows, scan, read, code, region } = s.build();
  assert.equal(rows.at(-1).text.length, 67200);
  const text = { id:'text', segment:'__TEXT', section:'__text', vmAddr:TEXT, size:BigInt(code.length), exec:true, fileOffset:0n };
  const start = a => (a < TEXT ? null : a >= TEXT + 64n ? TEXT + 64n : TEXT), regions = [text, region];
  const symbols = { funcs:BigUint64Array.of(TEXT, TEXT + 64n), functionCount:2, gen:1, nameAt:() => null, functionStartAt:start,
    functionAt:a => (start(a) == null ? null : { start:start(a), end:start(a) + 64n }), functionRange:a => ({ start:start(a), end:start(a) + 64n }) };
  const program = new ProgramIndex({ ...scan, regions:[text] }, symbols, text), blob = new Blob([code]);
  const service = new InvestigationService({
    backend:{ gen:1, file:{ size:blob.size, slice:(a, b) => blob.slice(a, b) }, readAt:read }, symbols, fields:null, program,
    ensureShapes:async () => null, imageBase:TEXT, codeRegion:() => text,
    store:{ get:key => ({ regions, sliceIndex:0, architecture:'arm64' })[key] ?? null },
    analysisQueries:{ snapshot:async () => ({ snapshotId:'synthetic' }), binaryInfo:async () => ({}) },
  });
  service.buildProgram = async () => program;
  service.collectStrings = async () => rows;
  const { ranked, context } = await service.investigate(compileGoal('コイン').goal, { autoWasm:true, budget:{ pinpoint:2 } });
  assert.ok(ranked.candidates.some(c => c.addr === TEXT && JSON.stringify(c.strings ?? c.reasons, (_, v) => (typeof v === 'bigint' ? String(v) : v)).includes('coin total')));
  assert.equal(context.strings, rows, 'the index itself keeps the run');
  assert.equal(ranked.coverageGaps.longTexts, 1);
});

test('REG-LONG-TEXT: only rows over the limit are left out, once, with the state of the index', () => {
  const rows = Object.assign([{ text:'a'.repeat(65535) }, { text:'b'.repeat(65536) }, { text:'c' }, { addr:1n }], { complete:true, scannedRegions:2 });
  const kept = packetRows(rows);
  assert.deepEqual([kept.map(row => row.text?.[0]), kept.leftOut, kept.complete, kept.scannedRegions], [['a', 'c', undefined], 1, true, 2]);
  assert.equal(packetRows(rows), kept);
  assert.equal(rows.length, 4);
  rows.push({ text:'d' });
  assert.equal(packetRows(rows).length, 4);
  const short = [{ text:'x' }];
  assert.equal(packetRows(short), short);
  assert.equal(packetRows(null), null);
});

test('REG-EVIDENCE-CUT: a shortened text says so and starts at a word', () => {
  const text = 'gacha rate window: the page for the gacha rate is not ready yet';
  const detail = { text, addr:0x20n };
  for (const candidate of [{ evidence:[{ code:'fn-string-ref', detail }] }, { reasons:[{ code:'string-ref', detail }] }]) {
    const [{ text:shown }] = extractCandidateReasons(candidate);
    assert.ok(shown.includes('…"') && !shown.includes(text.slice(0, 48)), shown);
  }
  assert.equal(clipAround("PopupWindowController::setVisible('button_gacha_move', true)", 32, 'gacha'), "…button_gacha_move', true)");
  assert.equal(clipAround('x'.repeat(60) + 'level', 36, 'level'), '…' + 'x'.repeat(29) + 'level');
});

test('#10273: one quoted text cannot span a terminator or decoding error', async () => {
  const { evidenceExcerpt } = await import('../js/format.js');
  assert.equal(evidenceExcerpt('unrelated\0Total score\0next', 36, 'score'), 'Total score');
  assert.equal(evidenceExcerpt('one\ufffdtwo', 36), 'one');
  assert.equal(evidenceExcerpt('通常の文章', 36), '通常の文章');
  assert.equal(evidenceExcerpt('XscoreYYY', 36, 'score'), '…score…');
  assert.equal(evidenceExcerpt('42/XscoreYYY#37', 36, 'score'), '…score…');
  assert.equal(evidenceExcerpt('before\tTotal score\x80other', 36, 'score'), 'Total score');
  for (const label of ['highScore', 'highScoreTotal', 'scoreboard', 'score_total', 'highscoretotal', 'HIGHSCOREBOARD']) {
    assert.equal(evidenceExcerpt(label, 36, 'score'), label);
  }
});

test('REG-SCORE-EXCERPT: only the matching record is quoted in both evidence paths', () => {
  for (const text of ['noise\0highScore\0tail', 'noise\n highScore\r\ntail', 'noise\u2028highScore\ufffdtail']) {
    const detail = { text, term:'score', addr:0x20n };
    for (const candidate of [{ evidence:[{ code:'fn-string-ref', detail }] }, { reasons:[{ code:'string-ref', detail }] }]) {
      const [reason] = extractCandidateReasons(candidate);
      assert.match(reason.text, /"highScore"/);
      assert.doesNotMatch(reason.text, /noise|tail/);
    }
  }
});
