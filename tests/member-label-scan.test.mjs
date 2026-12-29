import test from 'node:test';
import assert from 'node:assert/strict';
import { MemberLabelIndex, collectFieldLabels } from '../js/analysis/member-label-wasm.js';
import { runAutoBatch } from '../js/core/wasm-auto-batch.js';
import { Program, STATE, helper, op } from './helpers/state-key-program.mjs';

// Instructions the shared builder does not have.
const addr = (d, n, m) => (0x8b000000 | m << 16 | n << 5 | d) >>> 0;
const addwr = (d, n, m) => (0x0b000000 | m << 16 | n << 5 | d) >>> 0;
const movkw = (d, imm) => (0x72a00000 | imm << 5 | d) >>> 0;
const stur = (t, n, off) => (0xb8000000 | off << 12 | n << 5 | t) >>> 0;
const strd = (t, n, off) => (0xfd000000 | (off / 8) << 10 | n << 5 | t) >>> 0;
const cmpw = (n, m) => (0x6b00001f | m << 16 | n << 5) >>> 0;
const blt = words => (0x5400000b | words << 5) >>> 0;
const fcvtd = (d, n) => (0x1e22c000 | n << 5 | d) >>> 0;
const half = (s, i) => (s.charCodeAt(i) || 0) | (s.charCodeAt(i + 1) || 0) << 8;

const PLAYER = 0x100, ENEMY = 0x108; // global pointer slots
const global = (d, slot) => [op.adrp(d, STATE), op.ldr(d, d, slot)];
const string = (p, d, text) => {
  const at = p.text(text);
  return [op.adrp(d, at), op.add(d, d, Number(at & 4095n))];
};
const keep = [op.subSp(0x40), op.mov(19, 0)], done = [op.addSp(0x40), op.ret];
/** draw(label, object->field) with the object in `base`. */
const draw = (p, label, off, base = 19) => [string(p, 0, label), op.ldrw(1, base, off), op.bl('helper')];
/** object->field += w1 */
const gain = (off, base = 0) => [op.ldrw(8, base, off), addwr(8, 8, 1), op.strw(8, base, off)];
const show = (p, ...rows) => p.fn('show', keep, rows.map(([label, off]) => draw(p, label, off)), done);
/** So many readers of one offset that only a known object can link two functions. */
const crowd = (p, off) => { for (let i = 0; i < 200; ++i) p.fn(`crowd${i}`, op.ldrw(9, 0, off), op.ret); };

const program = build => { const p = new Program(); helper(p); build(p); return p.build(); };
async function scan(build, extra = {}) {
  const input = program(build), index = await collectFieldLabels({ ...input, ...extra });
  assert.ok(index, 'the engine built the index');
  const rows = async quantity => Object.fromEntries((await index.rank([quantity])).map(row => [input.name(row.addr), row]));
  const names = async quantity => Object.keys(await rows(quantity)).sort();
  const writes = Array.from({ length:index.writes.count }, (_, i) => {
    const { view } = index.writes, at = i * 32;
    return { name:input.name(index.address(index.starts[view.getUint32(at + 16, true)])), off:Number(view.getBigUint64(at, true)),
      root:view.getBigUint64(at + 8, true), updates:!!(view.getUint8(at + 29) & 15) };
  });
  return { input, index, rows, names, writes, at:name => input.at.get(name) };
}
function withEngine(value, fn) {
  const before = globalThis.HEX_ENGINE;
  globalThis.HEX_ENGINE = value;
  return Promise.resolve(fn()).finally(() => {
    if (before === undefined) delete globalThis.HEX_ENGINE; else globalThis.HEX_ENGINE = before;
  });
}

test('a label next to a field leads to the function that changes the field', async () => {
  const { index, rows, at } = await scan(p => show(p, ['Gold', 0x30]).fn('earn', gain(0x30), op.ret)
    .fn('other', gain(0x50), op.ret).fn('read', op.ldrw(8, 0, 0x30), op.ret));
  assert.equal(index.complete, true);
  const found = await rows('money');
  assert.deepEqual(Object.keys(found), ['earn']);
  assert.equal(found.earn.site, at('earn') + 8n);
  assert.equal(found.earn.label, 'Gold');
  assert.equal(found.earn.reader, at('show'));
  assert.equal(found.earn.keyed, false);
  assert.deepEqual(await index.rank(['food']), []);
});

test('REG-MEMBER-CLAMP: a counter capped by a branch is still an update', async () => {
  const { names, writes } = await scan(p => show(p, ['Gold', 0x30])
    // The constant arrives on the path that falls through, then on the one that jumps.
    .fn('capAfter', op.ldrw(8, 0, 0x30), addwr(8, 8, 1), op.movw(9, 9999), cmpw(8, 9), blt(2),
      op.movw(8, 9999), op.strw(8, 0, 0x30), op.ret)
    .fn('capBefore', op.ldrw(9, 0, 0x30), addwr(9, 9, 1), op.movw(8, 9999), cmpw(8, 9), blt(2),
      op.mov(8, 9), op.strw(8, 0, 0x30), op.ret)
    // Controls: two different counters, and a value that was only loaded.
    .fn('mixed', op.ldrw(8, 0, 0x50), addwr(8, 8, 1), op.cbz(2, 3),
      op.ldrw(8, 0, 0x30), addwr(8, 8, 1), op.strw(8, 0, 0x30), op.ret)
    .fn('fallback', op.ldrw(8, 0, 0x30), op.cbz(2, 2), op.movw(8, 5), op.strw(8, 0, 0x30), op.ret));
  assert.deepEqual(writes.filter(w => w.updates).map(w => w.name), ['capAfter', 'capBefore']);
  assert.deepEqual(writes.filter(w => !w.updates).map(w => w.name), ['mixed', 'fallback']);
  const found = await names('money');
  assert.ok(found.includes('capAfter') && found.includes('capBefore'), String(found));
});

test('REG-MEMBER-POINTER: publishing a pointer is not a change of the field', async () => {
  const { names } = await scan(p => p
    .fn('show', keep, string(p, 0, 'Gold'), op.ldr(1, 19, 8), op.bl('helper'), done)
    .fn('fromArgument', op.str(1, 0, 8), op.ret)
    .fn('fromField', op.ldr(8, 1, 0x20), op.str(8, 0, 8), op.ret)
    .fn('fromSum', op.ldr(8, 1, 0x20), addr(8, 8, 2), op.str(8, 0, 8), op.ret)
    .fn('counter', op.ldr(8, 0, 8), addr(8, 8, 1), op.str(8, 0, 8), op.ret));
  assert.deepEqual(await names('money'), ['counter']);
});

test('REG-MEMBER-POINTER: shifted and extended amounts can update the same field', async () => {
  const { names } = await scan(p => p
    .fn('show', keep, string(p, 0, 'Gold'), op.ldr(1, 19, 8), op.bl('helper'), done)
    .fn('counter', op.ldr(8, 0, 8), addr(8, 8, 1), op.str(8, 0, 8), op.ret)
    .fn('shifted', op.ldr(8, 0, 8), 0x8b010908, op.str(8, 0, 8), op.ret) // add x8,x8,x1,lsl #2
    .fn('extended', op.ldr(8, 0, 8), 0x8b21c108, op.str(8, 0, 8), op.ret)); // add x8,x8,w1,sxtw
  assert.deepEqual(await names('money'), ['counter', 'extended', 'shifted']);
});

test('REG-MEMBER-POINTER: a plain store of a number is kept', async () => {
  const { names, writes } = await scan(p => show(p, ['Gold', 0x30]).fn('set', op.strw(1, 0, 0x30), op.ret)
    .fn('setReal', strd(0, 0, 0x30), op.ret));
  assert.deepEqual(await names('money'), ['set']);
  assert.deepEqual(writes.map(w => w.name), ['set', 'setReal']);
});

test('REG-MEMBER-INLINE: a short key built from immediates is a label', async () => {
  const first = s => [op.movw(10, half(s, 0)), movkw(10, half(s, 2)), op.strw(10, 31, 0x10)];
  const write = (key, off) => [first(key), key.length > 4 ? [op.movw(11, key.charCodeAt(4)), op.strb(11, 31, 0x14)] : [],
    op.add(0, 31, 0x10), op.ldrw(1, 19, off), op.bl('helper')];
  const { index, rows } = await scan(p => p
    .fn('save', keep, write('coins', 0x30), done)
    .fn('load', keep, write('food', 0x40), done)
    // Control: the second key reuses the buffer of the first.
    .fn('reuse', keep, write('sword', 0x74), write('helm', 0x78), done)
    .fn('halves', keep, first('diamond'), op.movw(10, half('diamond', 3)), movkw(10, half('diamond', 5)), stur(10, 31, 0x13),
      op.add(0, 31, 0x10), op.ldrw(1, 19, 0x60), op.bl('helper'), done)
    .fn('binary', keep, op.movw(10, 0x0102), op.strw(10, 31, 0x10), op.ldrw(1, 19, 0x70), op.bl('helper'), done)
    .fn('earn', gain(0x30), op.ret).fn('eat', gain(0x40), op.ret).fn('mine', gain(0x60), op.ret));
  assert.deepEqual([...index.texts].sort(), ['coins', 'diamond', 'food', 'helm', 'sword']);
  for (const [quantity, name, label] of [['money', 'earn', 'coins'], ['food', 'eat', 'food'], ['gem', 'mine', 'diamond']]) {
    const found = await rows(quantity);
    assert.deepEqual(Object.keys(found), [name], quantity);
    assert.equal(found[name].label, label);
  }
});

test('REG-MEMBER-REUSE, REG-MEMBER-BEFORE: keys written one after another into one buffer', async () => {
  const write = (key, off) => [op.movw(10, half(key, 0)), movkw(10, half(key, 2)), op.strw(10, 31, 0x10),
    key.length > 4 ? [op.movw(11, key.charCodeAt(4)), op.strb(11, 31, 0x14)] : [], op.add(0, 31, 0x10), op.ldrw(1, 19, off), op.bl('helper')];
  const wide = (key, off) => [[0, 2, 4, 6].map((i, k) => (k ? op.movk : op.movz)(10, half(key, i), 16 * k)), op.str(10, 31, 0x10),
    op.add(0, 31, 0x10), op.ldrw(1, 19, off), op.bl('helper')];
  const save = (...body) => p => p.fn('save', keep, body, done).fn('one', gain(0x30), op.ret).fn('two', gain(0x40), op.ret);
  const longer = await scan(save(write('gold', 0x30), write('coins', 0x40)));
  assert.deepEqual([...longer.index.texts].sort(), ['coins', 'gold']);
  const other = await scan(save(write('gold', 0x30), wide('shields', 0x40)));
  assert.deepEqual([...other.index.texts].sort(), ['gold', 'shields']);
  const shield = await other.rows('shield');
  assert.ok(shield.two.points > (shield.one?.points ?? 0));
  const food = await (await scan(save(write('coins', 0x30), write('food', 0x40)))).rows('food');
  assert.ok(food.two.points > (food.one?.points ?? 0), JSON.stringify([food.one?.points, food.two.points]));
});

test('REG-MEMBER-ROOT-ROWS: half a million functions fit the scratch limit', async () => {
  const count = 530000, base = 0x100000000n;
  const code = new Uint32Array(count).fill(op.ret);
  code.set([op.adrp(0, STATE)(base), op.ldr(0, 0, PLAYER), op.bl('f')(base + 8n, () => base + 16n), op.ret]);
  const funcs = BigUint64Array.from({ length:count - 3 }, (_, i) => base + (i ? BigInt(4 * (i + 3)) : 0n));
  const { regions } = program(() => {});
  const index = await collectFieldLabels({ codeBytes:new Uint8Array(code.buffer), textVa:base, regions, strings:[],
    symbols:{ funcs, functionCount:funcs.length }, automatic:true });
  assert.equal(index.complete, true);
  assert.equal(index.rootOf(1, 1), BigInt(STATE) + BigInt(PLAYER));
});

test('REG-MEMBER-PASSES: the function behind 339,298 passed objects still knows its object', async () => {
  const count = 339298, each = 1000;
  const { index, at } = await scan(p => {
    p.fn('busy', op.ret);
    for (let from = 0; from < count; from += each) {
      p.fn(`caller${from}`, Array.from({ length:Math.min(each, count - from) }, () => [global(0, PLAYER), op.bl('busy')]), op.ret);
    }
    p.fn('last', global(0, ENEMY), op.bl('target'), op.ret).fn('target', gain(0x30), op.ret);
  }, { automatic:true });
  assert.equal(index.complete, true);
  assert.equal(index.gaps.rows, 0);
  assert.equal(index.rootOf(index.starts.indexOf(Number(at('target') - index.textVa)), 1), STATE + BigInt(ENEMY));
});

test('REG-MEMBER-BOUNDARY: the next label ends the reach of a label', async () => {
  const build = second => p => show(p, ['Gold', 0x30], [second, 0x40])
    .fn('earn', gain(0x30), op.ret).fn('eat', gain(0x40), op.ret);
  const { names } = await scan(build('Food'));
  assert.deepEqual(await names('money'), ['earn']);
  assert.deepEqual(await names('food'), ['eat']);
  // Control: without a second text the label reaches both fields.
  const alone = await scan(p => p.fn('show', keep, draw(p, 'Gold', 0x30), op.ldrw(1, 19, 0x40), op.bl('helper'), done)
    .fn('earn', gain(0x30), op.ret).fn('eat', gain(0x40), op.ret));
  const { earn, eat } = await alone.rows('money');
  assert.ok(earn.points > eat.points && eat.points > 0, `${earn.points} ${eat.points}`);
});

test('REG-MEMBER-FORMAT: each conversion of a format names its own argument', async () => {
  // Ten other loads push the values out of the label's reach, so only the call links them.
  const far = Array.from({ length:10 }, (_, i) => op.ldrw(9, 19, 0x100 + 4 * i));
  const line = (format, load) => p => p
    .fn('show', keep, load, far, string(p, 0, format), op.bl('helper'), done)
    .fn('heal', gain(0x30), op.ret).fn('cast', gain(0x34), op.ret);
  const cases = {
    registers:line('HP:%d MP:%d', [op.ldrw(1, 19, 0x30), op.ldrw(2, 19, 0x34)]),
    stack:line('HP:%d MP:%d', [op.ldrw(8, 19, 0x30), op.str(8, 31, 0), op.ldrw(8, 19, 0x34), op.str(8, 31, 8)]),
    reals:line('HP:%.1f MP:%.1f', [op.ldrs(0, 19, 0x30), fcvtd(0, 0), op.ldrs(1, 19, 0x34), fcvtd(1, 1)]),
  };
  for (const [name, build] of Object.entries(cases)) {
    const { index, input } = await scan(name === 'reals' ? p => {
      build(p);
      for (const [fn, off] of [['healReal', 0x30], ['castReal', 0x34]])
        p.fn(fn, op.ldrs(1, 0, off), op.fsub(1, 1, 0), op.strs(1, 0, off), op.ret);
    } : build);
    const found = async quantity => (await index.rank([quantity])).map(row => input.name(row.addr));
    const suffix = name === 'reals' ? 'Real' : '';
    assert.deepEqual(await found('hp'), [`heal${suffix}`], name);
    assert.deepEqual(await found('mp'), [`cast${suffix}`], name);
  }
  // Control: a caption without conversions names every value of the call.
  const caption = await scan(line('HP', [op.ldrw(1, 19, 0x30), op.ldrw(2, 19, 0x34)]));
  assert.deepEqual(await caption.names('hp'), ['cast', 'heal']);
});

const status = (p, ...path) => p.fn('show', op.subSp(0x40), path, draw(p, 'Exp', 0x30, 20), done);

test('REG-MEMBER-ROOT: the same global pointer means the same object', async () => {
  const { names, writes } = await scan(p => {
    status(p, global(20, PLAYER));
    crowd(p, 0x30);
    p.fn('player', global(9, PLAYER), gain(0x30, 9), op.ret).fn('enemy', global(9, ENEMY), gain(0x30, 9), op.ret)
      .fn('unknown', gain(0x30), op.ret);
  });
  assert.deepEqual(await names('exp'), ['player']);
  assert.deepEqual(writes.map(w => [w.name, w.root]), [['player', STATE + 0x100n], ['enemy', STATE + 0x108n], ['unknown', 0n]]);
});

test('REG-MEMBER-ROOT: a pointer inside another object is no global pointer', async () => {
  const child = (d, slot) => [global(d, slot), op.ldr(d, d, 0x20)];
  const { names, writes } = await scan(p => {
    status(p, child(20, PLAYER));
    crowd(p, 0x30);
    p.fn('enemyChild', child(9, ENEMY), gain(0x30, 9), op.ret);
  });
  assert.deepEqual(await names('exp'), []);
  assert.deepEqual(writes.map(w => [w.name, w.root]), [['enemyChild', 0n]]);
});

test('an object passed as an argument keeps its global pointer in the callee', async () => {
  const pass = (slot, name) => [global(0, slot), op.bl(name)];
  const { names } = await scan(p => {
    status(p, global(20, PLAYER));
    crowd(p, 0x30);
    p.fn('player', gain(0x30), op.ret).fn('enemy', gain(0x30), op.ret).fn('both', gain(0x30), op.ret)
      .fn('inner', gain(0x30), op.ret).fn('second', op.mov(9, 1), gain(0x30, 9), op.ret).fn('last', gain(0x30), op.ret)
      .fn('forward', op.bl('last'), op.ret)
      .fn('main', pass(PLAYER, 'player'), pass(ENEMY, 'enemy'), pass(PLAYER, 'both'), pass(ENEMY, 'both'),
        // Controls: the address of a part, and another argument position.
        global(0, PLAYER), op.add(0, 0, 0x10), op.bl('inner'),
        global(0, ENEMY), global(1, PLAYER), op.bl('second'), pass(PLAYER, 'forward'), op.ret);
  });
  assert.deepEqual(await names('exp'), ['last', 'player', 'second']);
});

test('the reader may receive the object as an argument too', async () => {
  const build = slot => p => {
    show(p, ['Exp', 0x30]);
    crowd(p, 0x30);
    p.fn('player', global(9, PLAYER), gain(0x30, 9), op.ret).fn('main', global(0, slot), op.bl('show'), op.ret);
  };
  assert.deepEqual(await (await scan(build(PLAYER))).names('exp'), ['player']);
  assert.deepEqual(await (await scan(build(ENEMY))).names('exp'), []);
});

test('several batches give the same answer as one', async () => {
  // 40 fillers of 16384 words exceed the 2 MiB window; the short ones do not.
  const build = words => p => {
    show(p, ['Gold', 0x30]);
    p.fn('earn', gain(0x30), op.ret);
    for (let i = 0; i < 40; ++i) p.fn(`filler${i}`, new Array(words - 1).fill(op.nop), op.ret);
    p.fn('late', gain(0x30), op.ret).fn('eat', gain(0x40), op.ret)
      .fn('lateShow', keep, draw(p, 'Food', 0x40), done);
  };
  const answer = async ({ index, input }) => Promise.all(['money', 'food'].map(async q => (await index.rank([q])).map(row =>
    [input.name(row.addr), row.site - row.addr, row.points, row.label, input.name(row.reader)])));
  const one = await scan(build(2)), many = await scan(build(16384));
  assert.ok(many.index.size > 2 * 1024 * 1024 && one.index.size < 4096);
  assert.equal(many.index.complete, true);
  const expected = await answer(one);
  assert.deepEqual(expected.map(rows => rows.map(row => row[0])), [['earn', 'late'], ['eat']]);
  assert.deepEqual(await answer(many), expected);
});

test('a full record table resumes at the function that did not fit', async () => {
  const count = 1200, offsets = Array.from({ length:30 }, (_, i) => 0x100 + 4 * i);
  const { index, writes } = await scan(p => {
    for (let i = 0; i < count; ++i) p.fn(`w${i}`, offsets.map(o => op.strw(1, 0, o)), op.ret);
  });
  // 1200 x 30 rows exceed one table of 32768. Nothing is lost or counted twice.
  assert.equal(writes.length, count * offsets.length);
  assert.deepEqual(offsets.map(o => index.counts[o]), offsets.map(() => count));
});

test('an oversized function is skipped and reported, and the rest is still scanned', async () => {
  const { index, names } = await scan(p => show(p.fn('huge', new Array(16385).fill(op.nop)), ['Gold', 0x30])
    .fn('earn', gain(0x30), op.ret));
  assert.equal(index.complete, false);
  assert.deepEqual(await names('money'), ['earn']);
});

test('REG-STATE-KEY-PARTIAL: a function that changes more fields than the table is reported', async () => {
  const complete = async n => (await scan(p => p.fn('wide', Array.from({ length:n }, (_, i) => gain(4 * i)), op.ret))).index.complete;
  assert.equal(await complete(1024), true);
  assert.equal(await complete(1025), false);
});

test('the engine rejects malformed requests', () => {
  const HEAD = 64, WORK = 1024 * 1024, COUNTS = 16384 * 4;
  const call = (operation, tables, fill, { bytes = HEAD + tables + (operation === 0 ? COUNTS : 0) + WORK, shift = 0 } = {}) =>
    runAutoBatch('member_scan', 'hex_member_scan', bytes + 8, (run, buffer, ptr) => {
      const words = new Uint32Array(buffer, ptr, (bytes >> 2) + 2);
      words.fill(0); fill(words);
      return [run(ptr + shift, bytes, operation)];
    });
  // One function of two words: str w1, [x0, #0x30]; ret. Two output rows, the write and its form.
  const one = extra => w => {
    w.set([2, 0, 1, 0, 0, 2]);
    w.set([0, 2, 0x1000, 1, op.strw(1, 0, 0x30), op.ret], 16);
    extra?.(w);
  };
  assert.deepEqual(call(0, 0, () => {}), [0]);
  assert.deepEqual(call(1, 0, () => {}), [0]);
  assert.deepEqual(call(0, 24 + 96, one()), [2]);
  assert.deepEqual(call(2, 0, () => {}), [0]);
  // A function calling the word after itself: one row, and no room for it.
  const caller = capacity => w => { w.set([2, 0, 1, 0, 0, capacity]); w.set([0, 2, 0x1000, 1, op.ret, 0x94000001], 16); };
  assert.deepEqual(call(2, 24 + 16, caller(1)), [1]);
  assert.deepEqual(call(2, 24, caller(0)), [-2], 'the calls of the first function do not fit');
  assert.deepEqual(call(3, 0, () => {}), [-1], 'unknown operation');
  assert.deepEqual(call(1, 0, () => {}, { bytes:56 }), [-1], 'no room for the header');
  assert.deepEqual(call(1, 0, () => {}, { bytes:HEAD + WORK - 8 }), [-1], 'workspace too small');
  assert.deepEqual(call(1, 0, () => {}, { shift:4 }), [-1], 'unaligned buffer');
  for (const [cell, what] of ['code', 'ranges', 'functions', 'texts', 'inlines', 'output'].entries()) {
    assert.deepEqual(call(0, 0, w => { w[cell] = 1; }), [-1], `${what} beyond the buffer`);
    assert.deepEqual(call(0, 0, w => { w[cell] = 0x80000000; }), [-1], `${what} size wraps in 32 bits`);
  }
  assert.deepEqual(call(0, 24 + 96, one(w => { w[17] = 3; })), [-1], 'function beyond the code');
  assert.deepEqual(call(0, 24 + 96, one(w => { w[16] = 2; })), [-1], 'empty function');
  assert.deepEqual(call(0, 24 + 96, one(w => { w[18] = 0x1002; })), [-1], 'unaligned function');
  assert.deepEqual(call(0, 24, one(w => { w[5] = 0; })), [-2], 'the first function does not fit');
  assert.deepEqual(call(0, 24 + 48, one(w => { w[5] = 1; })), [-2], 'only a part of its rows fits');
  const two = (first, last) => w => { w.set([2, 0, 2]); w.set([0, 2, 0, 0, first, last, 0, 0], 16); };
  assert.deepEqual(call(0, 40, two(1, 2)), [-1], 'overlapping functions');
  const texts = (a, b) => w => { w[3] = 2; w[16] = a; w[22] = b; };
  assert.deepEqual(call(1, 48, texts(1, 2)), [0]);
  assert.deepEqual(call(1, 48, texts(2, 2)), [-1], 'texts out of order');
  const inlines = (a, b) => w => { w[4] = 2; w[16] = a; w[20] = b; };
  assert.deepEqual(call(1, 32, inlines(0, 1)), [0]);
  assert.deepEqual(call(1, 32, inlines(1, 0)), [-1], 'inline texts out of order');
});

test('cancellation, unusable input and an absent engine', async () => {
  const input = program(p => show(p, ['Gold', 0x30]).fn('earn', gain(0x30), op.ret));
  assert.equal(await collectFieldLabels({ ...input, codeBytes:null }), null);
  const controller = new AbortController();
  const index = new MemberLabelIndex({ ...input, signal:controller.signal });
  const automatic = new MemberLabelIndex({ ...input, automatic:true });
  assert.equal(await index.build(), true);
  assert.equal(await automatic.build(), true);
  assert.equal((await index.rank(['money'])).length, 1);
  await withEngine('js', async () => {
    assert.equal(await collectFieldLabels(input), null, 'manual search continues without this evidence');
    assert.equal(await index.rank(['money']), null);
    await assert.rejects(collectFieldLabels({ ...input, automatic:true }), { code:'AUTO_WASM_REQUIRED' });
    await assert.rejects(automatic.rank(['money']), { code:'AUTO_WASM_REQUIRED' });
  });
  controller.abort();
  await assert.rejects(collectFieldLabels({ ...input, signal:controller.signal }), { name:'AbortError' });
  await assert.rejects(index.rank(['money']), { name:'AbortError' });
});

test('cancellation between two batches stops the scan', async () => {
  const controller = new AbortController();
  const input = program(p => { for (let i = 0; i < 40; ++i) p.fn(`f${i}`, new Array(16383).fill(op.nop), op.ret); });
  const pending = collectFieldLabels({ ...input, signal:controller.signal });
  controller.abort(); // the first batch has run synchronously
  await assert.rejects(pending, { name:'AbortError' });
});
