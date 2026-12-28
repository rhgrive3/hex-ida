import test from 'node:test';
import assert from 'node:assert/strict';
import { collectCountdowns, collectStateKeys, hasSharedState } from '../js/analysis/state-key-wasm.js';
import { runAutoBatch } from '../js/core/wasm-auto-batch.js';
import { FILLER, Program, REGIONS, STATE, helper, op } from './helpers/state-key-program.mjs';

const program = build => { const p = new Program(); helper(p); build(p); return p.build(); };
async function scan(build, extra = {}) {
  const input = program(build), result = await collectStateKeys({ ...input, ...extra });
  const uses = key => Object.fromEntries((result.items.find(item => item.key === key)?.uses ?? [])
    .map(use => [input.name(use.addr), use]));
  return { input, result, uses, keys:result.items.map(item => item.key).sort() };
}
function withEngine(value, fn) {
  const before = globalThis.HEX_ENGINE;
  globalThis.HEX_ENGINE = value;
  return Promise.resolve(fn()).finally(() => {
    if (before === undefined) delete globalThis.HEX_ENGINE; else globalThis.HEX_ENGINE = before;
  });
}

test('REG-STATE-KEY-INLINE: a key built in registers names the field that another function updates', async () => {
  const { result, uses, keys } = await scan(p => p.saver('save', [...FILLER, ['karma', 0x180]])
    .bump('earn', 0x180).clear('reset', 0x180).read('show', 0x180).bump('other', 0x100, 0x120, 0x140, 0x1c0));
  assert.equal(result.complete, true);
  assert.deepEqual(keys, ['alpha', 'beta', 'gamma', 'karma']);
  const karma = uses('karma');
  assert.deepEqual(Object.keys(karma).sort(), ['earn', 'reset', 'save', 'show']);
  assert.equal(karma.earn.points, 56);
  assert.equal(karma.earn.updates, true);
  assert.equal(karma.reset.points, 18);
  assert.equal(karma.save.points, 8);
  assert.equal(karma.save.serializer, true);
  assert.equal(karma.show.points, 6);
  assert.ok(karma.earn.lr >= 1);
  for (const name of ['reset', 'save', 'show']) assert.equal(karma[name].lr, 0, `${name} does not identify the value`);
});

test('a literal key gives the same result as an inline one, and a plain store is weaker than an update', async () => {
  const build = literal => p => p.saver('save', [...FILLER, ['karma', 0x180]], { literal })
    .store('set', 0x180).bump('earn', 0x180);
  const a = await scan(build(false)), b = await scan(build(true));
  const points = r => Object.entries(r.uses('karma')).map(([name, use]) => [name, use.points]).sort();
  assert.deepEqual(points(a), points(b));
  assert.equal(a.uses('karma').set.points, 44);
});

test('REG-STATE-KEY-PAIR: key-before-field loaders do not shift every name by one field', async () => {
  const names = ['alpha', 'beta', 'gamma', 'delta'], offsets = [0x100, 0x120, 0x140, 0x160];
  const { uses } = await scan(p => {
    // name; helper; store the result. Field i follows key i.
    p.fn('load', op.subSp(0x40), names.map((key, i) => [
      p.literalKey(key), op.bl('helper'), op.adrp(8, STATE), op.strw(0, 8, offsets[i]),
    ]), op.addSp(0x40), op.ret);
    offsets.forEach((o, i) => p.bump(`bump${i}`, o));
  });
  names.forEach((key, i) => assert.deepEqual(
    Object.keys(uses(key)).filter(name => name.startsWith('bump')), [`bump${i}`], key));
});

test('REG-STATE-KEY-PAIR: two pairs are not enough to call a function a serializer', async () => {
  const { keys } = await scan(p => p.saver('log', FILLER.slice(0, 2)).bump('earn', 0x100));
  assert.deepEqual(keys, []);
});

test('REG-STATE-KEY-SPILL: a base kept in a stack slot across calls still names its fields', async () => {
  const { uses } = await scan(p => p.fn('save', op.subSp(0x60),
    op.adrp(21, STATE), op.str(21, 31, 0x48),
    [...FILLER, ['karma', 0x180]].map(([key, o]) => [
      op.ldr(9, 31, 0x48), op.ldrw(9, 9, o), p.literalKey(key), op.bl('helper'),
    ]), op.addSp(0x60), op.ret).bump('earn', 0x180));
  assert.equal(uses('karma').earn?.points, 56);
});

test('REG-STATE-KEY-SPILL: a slot written twice is not trusted', async () => {
  const { keys } = await scan(p => p.fn('save', op.subSp(0x60),
    op.adrp(21, STATE), op.str(21, 31, 0x48), op.str(1, 31, 0x48),
    FILLER.map(([key, o]) => [op.ldr(9, 31, 0x48), op.ldrw(9, 9, o), p.literalKey(key), op.bl('helper')]),
    op.addSp(0x60), op.ret).bump('earn', 0x100));
  assert.deepEqual(keys, []);
});

test('REG-STATE-KEY-NAME: sentences and formats are not keys', async () => {
  const { keys } = await scan(p => p.saver('log', [...FILLER, ['karma: %d', 0x180], ['ui/a.png', 0x1a0]], { literal:true })
    .bump('earn', 0x100, 0x120, 0x140, 0x180, 0x1a0));
  assert.deepEqual(keys, ['alpha', 'beta', 'gamma']);
});

test('REG-STATE-KEY-AMBIGUOUS: a key for many fields, or a field with two keys, names nothing', async () => {
  const { keys } = await scan(p => p.saver('save', [...FILLER,
    ['id', 0x180], ['delta', 0x1a0], ['id', 0x1c0], ['left', 0x1e0], ['id', 0x200], ['right', 0x1e0]])
    .bump('earn', 0x100, 0x120, 0x140, 0x180, 0x1a0, 0x1c0, 0x1e0, 0x200));
  assert.deepEqual(keys, ['alpha', 'beta', 'delta', 'gamma']);
});

test('REG-STATE-KEY-SWEEP: touching every named field is housekeeping, not the purpose of one', async () => {
  const pairs = Array.from({ length:8 }, (_, i) => [`key${'abcdefgh'[i]}`, 0x100 + i * 0x20]);
  const { uses } = await scan(p => p.saver('save', pairs).bump('refresh', ...pairs.map(x => x[1])).bump('earn', 0x100));
  const { earn, refresh } = uses('keya');
  assert.equal(earn.points, 56);
  assert.equal(refresh.points, 14);
  assert.equal(refresh.named, 8);
  assert.equal(refresh.lr, 0);
});

test('REG-STATE-KEY-CONSTANT: fields that nobody else writes are a constant table', async () => {
  const { keys } = await scan(p => p.saver('table', FILLER).read('show', 0x100, 0x120, 0x140));
  assert.deepEqual(keys, []);
});

test('REG-STATE-KEY-COMMON: a field written from everywhere does not single out a writer', async () => {
  const { uses } = await scan(p => {
    p.saver('save', FILLER);
    for (let i = 0; i < 30; i++) p.bump(`w${i}`, 0x100);
    p.read('show', 0x100);
  });
  const alpha = uses('alpha');
  assert.ok(alpha.w0.points < 8, String(alpha.w0.points));
  assert.equal(alpha.w0.lr, 0);
  assert.equal(alpha.show, undefined);
});

test('a countdown needs a stored value, an elapsed amount, a write back and a zero test', async () => {
  const load = [op.adrp(8, STATE), op.ldrs(1, 8, 0x200)];
  const { at, name, ...input } = program(p => p
    .fn('tick', load, op.fsub(1, 1, 0), op.strs(1, 8, 0x200), op.fcmp0(1), op.ret)
    .fn('mine', op.ldrs(1, 0, 0x20), op.fsub(1, 1, 0), op.strs(1, 0, 0x20), op.fcmp0(1), op.ret)
    .fn('noStore', load, op.fsub(1, 1, 0), op.fcmp0(1), op.ret)
    .fn('noTest', load, op.fsub(1, 1, 0), op.strs(1, 8, 0x200), op.ret)
    .fn('elsewhere', load, op.fsub(1, 1, 0), op.strs(1, 8, 0x204), op.fcmp0(1), op.ret)
    .fn('constant', load, op.ldrs(2, 8, 0x208), op.fsub(1, 1, 2), op.strs(1, 8, 0x200), op.fcmp0(1), op.ret));
  assert.ok(at.size);
  const { rows, complete } = await collectCountdowns(input);
  assert.equal(complete, true);
  assert.deepEqual(rows.map(r => [name(r.addr), r.shared]), [['tick', true], ['mine', false]]);
});

test('an oversized function is skipped and reported, and the rest is still scanned', async () => {
  const { result, uses } = await scan(p => p.fn('huge', Array(16385).fill(op.nop))
    .saver('save', FILLER).bump('earn', 0x100));
  assert.equal(result.complete, false);
  assert.equal(uses('alpha').earn.points, 56);
});

test('a full record table resumes at the function that did not fit', async () => {
  const count = 900;
  const { uses } = await scan(p => {
    p.saver('save', Array.from({ length:20 }, (_, i) => [`key${String.fromCharCode(97 + i)}`, 0x100 + 0x20 * i]));
    for (let i = 0; i < count; i++) p.read(`r${i}`, ...Array.from({ length:20 }, (_, k) => 0x100 + 0x20 * k));
    p.bump('earn', 0x100);
  });
  // 900 x 20 accesses exceed one table of 16384. Nothing is lost or doubled.
  assert.equal(Object.keys(uses('keya')).filter(name => /^r\d/.test(name)).length, count);
});

test('REG-STATE-KEY-BATCH: a text made of tiny functions stays inside the scratch limit', async () => {
  const count = 400000, code = new Uint32Array(count).fill(op.ret);
  const funcs = BigUint64Array.from({ length:count }, (_, i) => 0x100000000n + BigInt(4 * i));
  const result = await collectStateKeys({ codeBytes:new Uint8Array(code.buffer), textVa:0x100000000n, regions:REGIONS,
    strings:[], symbols:{ funcs, functionCount:count }, automatic:true });
  assert.deepEqual(result, { items:[], complete:true });
});

test('the engine rejects malformed requests without touching the output', () => {
  const workspace = 512 * 1024;
  const call = (head, fill, op = 0, bytes = head + workspace) => runAutoBatch('state_key_scan', 'hex_state_key_scan', bytes, (run, buffer, ptr) => {
    const words = new Uint32Array(buffer, ptr, bytes / 4);
    words.fill(0); fill(words);
    return [run(ptr, bytes, op)];
  });
  assert.deepEqual(call(64, () => {}), [0]);
  assert.deepEqual(call(64, () => {}, 0, 64 + workspace - 8), [-1], 'workspace too small');
  assert.deepEqual(call(64, () => {}, 4), [-1], 'unknown operation');
  assert.deepEqual(call(64, w => { w[2] = 0xffffffff; }), [-1], 'code beyond the buffer');
  assert.deepEqual(call(64, w => { w[4] = 0x20000000; }), [-1], 'size wraps in 32 bits');
  assert.deepEqual(call(64, w => { w[0] = 2; }), [-1], 'unaligned text');
  assert.deepEqual(call(80, w => { w[2] = 1; w[4] = 1; w[16] = 0; w[17] = 9; }), [-1], 'extent beyond the code');
  const rank = (bytes, ...args) => runAutoBatch('state_key_rank', 'hex_state_key_rank', bytes, (run, buffer, ptr) => {
    new Uint8Array(buffer, ptr, bytes).fill(0);
    return [run(ptr, bytes, ...args)];
  });
  assert.deepEqual(rank(48, 1, 1, 1, 1), [1]);
  assert.deepEqual(rank(48, 1, 2, 1, 1), [-1], 'row count beyond the buffer');
  assert.deepEqual(rank(40, 1, 1, 0, 1), [-1], 'cell beyond the table');
  assert.deepEqual(rank(48, 2, 1, 1, 1), [-1], 'unknown operation');
});

test('no shared state, no text, cancellation and an absent engine', async () => {
  const input = program(p => p.saver('save', FILLER).bump('earn', 0x100));
  const readOnly = REGIONS.filter(r => r.section !== '__bss');
  assert.equal(hasSharedState(REGIONS), true);
  assert.equal(hasSharedState(readOnly), false);
  assert.equal(await collectStateKeys({ ...input, regions:readOnly }), null);
  assert.equal(await collectStateKeys({ ...input, codeBytes:null }), null);
  const controller = new AbortController();
  controller.abort();
  await assert.rejects(collectStateKeys({ ...input, signal:controller.signal }), { name:'AbortError' });
  await withEngine('js', async () => {
    assert.equal(await collectStateKeys(input), null, 'manual search continues without this evidence');
    await assert.rejects(collectStateKeys({ ...input, automatic:true }), { code:'AUTO_WASM_REQUIRED' });
  });
});
