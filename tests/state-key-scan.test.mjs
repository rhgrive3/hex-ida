import test from 'node:test';
import assert from 'node:assert/strict';
import { StateKeyScan, collectCountdowns, collectStateKeys, hasSharedState } from '../js/analysis/state-key-wasm.js';
import { MAX_CODE_BYTES, codeBehind, readCodeTail } from '../js/analysis/wasm-input-builder.js';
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
  assert.equal(karma.earn.writers, 2);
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

test('REG-STATE-KEY-SPILL: a slot that a branch may replace is not trusted', async () => {
  const { keys } = await scan(p => p.fn('save', op.subSp(0x60),
    op.adrp(21, STATE), op.str(21, 31, 0x48),
    op.cbz(1, 3), op.adrp(22, STATE + 0x1000n), op.str(22, 31, 0x48),
    FILLER.map(([key, o]) => [op.ldr(9, 31, 0x48), op.ldrw(9, 9, o), p.literalKey(key), op.bl('helper')]),
    op.addSp(0x60), op.ret).bump('earn', 0x100, 0x120, 0x140).bump('late', 0x1100, 0x1120, 0x1140));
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

test('REG-STATE-KEY-CELLS: thousands of saved fields are matched without comparing all pairs', async () => {
  // Overlapping, adjacent and unordered cells; the expected uses come from a plain search.
  const count = 1200, key = i => `k${String.fromCharCode(97 + i % 26, 97 + (i / 26 | 0) % 26, 97 + (i / 676 | 0))}`;
  const place = i => 0x100 + 8 * ((i * 7) % count);
  const { uses, result } = await scan(p => {
    for (let from = 0; from < count; from += 40) p.saver(`save${from}`, Array.from({ length:40 }, (_, i) => [key(from + i), place(from + i)]));
    for (let i = 0; i < count; i += 97) p.bump(`earn${i}`, place(i));
    p.bump('beside', place(0) + 4);
  });
  assert.equal(result.complete, true);
  for (let i = 0; i < count; i += 97) assert.deepEqual(Object.keys(uses(key(i))).filter(n => n.startsWith('earn')), [`earn${i}`]);
  assert.equal(uses(key(0)).beside, undefined);
});

test('REG-STATE-KEY-PARTIAL: a function with more fields than the table is reported', async () => {
  const touch = n => Array.from({ length:n }, (_, i) => [op.ldrw(9, 8, 0x100 + 4 * i)]);
  const complete = async n => (await scan(p => p.saver('save', FILLER).bump('earn', 0x100)
    .fn('wide', op.adrp(8, STATE), touch(n), op.ret))).result.complete;
  assert.equal(await complete(512), true);
  assert.equal(await complete(513), false);
});

test('REG-STATE-KEY-PARTIAL: more than eight private timers in one function are reported', async () => {
  const run = async n => (await collectCountdowns(program(p => p.fn('tick', Array.from({ length:n }, (_, i) => [
    op.ldrs(1, 19, 4 * i), op.fsub(1, 1, 0), op.strs(1, 19, 4 * i), op.fcmp0(1)]).flatMap(x => [op.adrp(19, STATE), x]), op.ret)))).complete;
  assert.equal(await run(8), true);
  assert.equal(await run(9), false);
});

test('REG-STATE-KEY-PARTIAL: more keys than the item table are reported', () => {
  const n = 4097, bytes = n * 80;
  const dropped = runAutoBatch('state_key_rank', 'hex_state_key_rank', bytes, (rank, buffer, ptr) => {
    const view = new DataView(buffer, ptr, bytes);
    new Uint8Array(buffer, ptr, bytes).fill(0);
    for (let i = 0; i < n; ++i) {
      view.setBigUint64(i * 72, STATE, true); view.setInt32(i * 72 + 8, i * 8, true);
      view.setUint32(i * 72 + 12, 4, true); view.setUint32(i * 72 + 16, 1, true); view.setUint32(i * 72 + 20, i / 100 | 0, true);
      const text = new TextEncoder().encode(`k${i}`);
      view.setUint32(i * 72 + 24, text.length, true); new Uint8Array(buffer, ptr + i * 72 + 32, text.length).set(text);
    }
    assert.equal(rank(ptr, bytes, 0, n, 0), 4096);
    return Array.from({ length:n }, (_, i) => view.getUint32(i * 72 + 28, true)).filter(item => item === 0xffffffff);
  });
  assert.equal(dropped.length, 1);
});

test('REG-STATE-KEY-WIDE: thousands of long keys in one function are selected in a bounded time', () => {
  const functions = 32, each = 2048, n = functions * each, bytes = n * 80;
  const result = runAutoBatch('state_key_rank', 'hex_state_key_rank', bytes, (rank, buffer, ptr) => {
    const view = new DataView(buffer, ptr, bytes), blob = new Uint8Array(buffer, ptr, bytes), encoder = new TextEncoder();
    blob.fill(0);
    for (let i = 0; i < n; ++i) {
      view.setBigUint64(i * 72, STATE, true); view.setInt32(i * 72 + 8, i % each * 8, true);
      view.setUint32(i * 72 + 12, 4, true); view.setUint32(i * 72 + 16, 1, true); view.setUint32(i * 72 + 20, i / each | 0, true);
      // Equal but for the last letters, the worst case of a comparison.
      const text = encoder.encode(`k${String(i % each).padStart(39, '0')}`);
      view.setUint32(i * 72 + 24, text.length, true); blob.set(text, i * 72 + 32);
    }
    const before = process.cpuUsage(), items = rank(ptr, bytes, 0, n, 0), used = process.cpuUsage(before);
    return { items, last:view.getUint32((n - 1) * 72 + 28, true), seconds:(used.user + used.system) / 1e6 };
  });
  assert.deepEqual([result.items, result.last], [each, each]);
  // 0.5 s here, 16 s when every pair of texts was compared.
  assert.ok(result.seconds < 5, `${result.seconds} s`);
});

test('REG-STATE-KEY-CUT: functions behind the 32 MiB window make the result partial', async () => {
  const input = program(p => p.saver('save', FILLER).bump('earn', 0x100));
  const all = await collectStateKeys(input);
  assert.equal(all.complete, true);
  // The reader stops before the last function, which the region still holds.
  const last = Number(input.symbols.funcs[input.symbols.funcs.length - 1] - input.textVa);
  const cut = await collectStateKeys({ ...input, codeBytes:input.codeBytes.subarray(0, last) });
  assert.equal(cut.complete, false);
  // A function of another section is not missing code.
  const text = REGIONS.map(r => r.id === 'text' ? { ...r, size:BigInt(last) } : r);
  assert.equal((await collectStateKeys({ ...input, codeBytes:input.codeBytes.subarray(0, last), regions:text })).complete, true);
});

test('REG-STATE-KEY-TAIL: code behind the 32 MiB window is scanned, also across its edge', async () => {
  // The program starts one page before the edge, and `save` lies across it.
  const at = MAX_CODE_BYTES - 4096, move = va => va + BigInt(at);
  const own = program(p => p.fn('pad', ...Array.from({ length:1000 }, () => op.nop), op.ret)
    .saver('save', [...FILLER, ['karma', 0x180]]).bump('earn', 0x180));
  const save = Number(own.at.get('save') - own.textVa), earn = Number(own.at.get('earn') - own.textVa);
  assert.ok(save < 4096 && earn > 4096, `${save} ${earn}`);
  const text = new Uint8Array(at + own.codeBytes.length);
  new Uint32Array(text.buffer, 0, at / 4).fill(op.ret);
  text.set(own.codeBytes, at);
  const filler = Array.from({ length:512 }, (_, i) => own.textVa + BigInt(i * 65536)).filter(va => va < move(own.textVa));
  const funcs = BigUint64Array.from([...filler, ...Array.from(own.symbols.funcs, move)]);
  const regions = REGIONS.map(r => r.id === 'text' ? { ...r, size:BigInt(text.length) } : { ...r, vmAddr:move(r.vmAddr) });
  const input = { codeBytes:text.subarray(0, MAX_CODE_BYTES), textVa:own.textVa, regions, automatic:true,
    strings:own.strings.map(s => ({ ...s, addr:move(s.addr) })), symbols:{ funcs, functionCount:funcs.length } };
  const cut = await collectStateKeys(input);
  assert.equal(cut.complete, false);
  assert.equal(cut.gaps.bytes, text.length - MAX_CODE_BYTES);
  const file = new Blob([new Uint8Array(16), text]);
  const app = { backend:{ file }, store:{ get:key => key === 'regions' ? regions.map(r => r.exec ? { ...r, fileOffset:16n } : r) : null } };
  assert.equal(codeBehind(app, own.textVa, MAX_CODE_BYTES), text.length - MAX_CODE_BYTES);
  const codeTail = await readCodeTail(app, own.textVa, MAX_CODE_BYTES);
  const all = await collectStateKeys({ ...input, codeTail });
  assert.equal(all.complete, true);
  assert.ok(all.items.find(item => item.key === 'karma')?.uses.some(use => use.addr === move(own.at.get('earn')) && use.updates));
  // The tail has a limit of its own (64 MiB). What follows it stays a gap,
  // whether a known function starts there or not.
  const shorter = await collectStateKeys({ ...input, codeTail:codeTail.subarray(0, earn - 4096) });
  assert.deepEqual([shorter.complete, shorter.gaps?.bytes], [false, own.codeBytes.length - earn]);
  const known = funcs.filter(va => va < move(own.at.get('earn')));
  const unknown = await collectStateKeys({ ...input, codeTail:codeTail.subarray(0, earn - 4096), symbols:{ funcs:known, functionCount:known.length } });
  assert.deepEqual([unknown.complete, unknown.gaps?.bytes], [false, own.codeBytes.length - earn]);
  // A truncated file has no usable tail, so the gap above stays.
  app.backend.file = file.slice(0, file.size - 4);
  assert.equal(await readCodeTail(app, own.textVa, MAX_CODE_BYTES), null);
  const stop = new AbortController(); stop.abort();
  app.backend.file = file;
  assert.equal(await readCodeTail(app, own.textVa, MAX_CODE_BYTES, stop.signal), null);
});

test('REG-STATE-KEY-ACCESSORS: a field reached through a late accessor keeps its key', async () => {
  const state = [op.adrp(0, STATE), op.add(0, 0, 0), op.ret];
  const build = count => p => {
    p.fn('save', op.subSp(0x40), [...FILLER, ['karma', 0x180]].map(([key, off]) => [
      op.bl('state'), op.ldrw(9, 0, off), p.literalKey(key), op.bl('helper'),
    ]), op.addSp(0x40), op.ret).bump('earn', 0x180);
    for (let i = 0; i < count; ++i) p.fn(`a${i}`, state);
    p.fn('state', state);
  };
  const many = await scan(build(175834), { automatic:true });
  assert.equal(many.result.complete, true);
  assert.equal(many.uses('karma').earn?.updates, true);
  // Beyond the table the rest is counted, once.
  const over = await scan(build(240010), { automatic:true });
  assert.equal(over.result.complete, false);
  const table = new StateKeyScan(over.input);
  assert.equal(await table.summarize(), true);
  assert.equal(table.summaries.length, 240000);
  assert.equal(over.result.gaps.rows, table.gaps.rows);
  assert.ok(table.gaps.rows >= 11 && table.gaps.rows < 20, String(table.gaps.rows));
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
  assert.deepEqual(rank(40, 1, 1, 1), [1]);
  assert.deepEqual(rank(40, 1, 2, 1), [-1], 'row count beyond the buffer');
  assert.deepEqual(rank(32, 1, 1, 0), [-1], 'cell beyond the table');
  assert.deepEqual(rank(40, 2, 1, 1), [-1], 'unknown operation');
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
