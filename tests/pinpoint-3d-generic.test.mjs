import test from 'node:test';
import assert from 'node:assert/strict';
import { collectFieldLabels } from '../js/analysis/member-label-wasm.js';
import { quantitiesOf, asksForAmount } from '../js/analysis/quantity-words.js';
import { compileGoal } from '../js/goalc.js';
import { evidenceInfo, isIdentifying } from '../js/evidence.js';
import { reasonText } from '../js/narrate.js';
import { Program, STATE, op, helper } from './helpers/state-key-program.mjs';

const tail = name => (pc, address) => op.bl(name)(pc, address) & 0x7fffffff;
const add = (d, n, m) => 0x0b000000 | m << 16 | n << 5 | d;
const change = (base, off) => [op.ldrw(9, base, off), add(9, 9, 2), op.strw(9, base, off)];
const show = (p, off) => p.fn('show', op.ldrw(1, 0, off), p.literalKey('Score'), op.bl('helper'), op.ret);
async function scan(build) {
  const p = helper(new Program());
  build(p);
  const input = p.build(), index = await collectFieldLabels({ ...input, automatic:true });
  assert.equal(index.complete, true);
  const named = rows => Object.fromEntries(rows.map(row => [input.name(row.addr), row]));
  const writes = {}, { count, view } = index.writes;
  for (let i = 0; i < count * 32; i += 32) {
    const fn = input.name(index.address(index.starts[view.getUint32(i + 16, true)]));
    writes[fn] = { off:Number(view.getBigUint64(i, true)), root:view.getBigUint64(i + 8, true), mod:view.getUint8(i + 29) };
  }
  return { writes, index, input, shapes:named(index.shapes), rank:async id => named(await index.rank([id])) };
}

test('REG-MEMBER-INDEXED scaled, extended, compound and register-offset addresses retain identity', async () => {
  const scaled = 0x8b21c808; // add x8,x0,w1,sxtw #2
  const split = [0x937e7c28, 0x8b080008]; // sbfiz x8,x1,#2,#32; add x8,x0,x8
  const { writes, shapes, rank } = await scan(p => {
    p.fn('clamp', scaled, op.ldrw(9, 8, 76), 0x4b020129, 0x0aa97d29, op.strw(9, 8, 76), op.ret)
      .fn('split', split, op.ldrw(9, 8, 48), add(9, 9, 2), split, op.strw(9, 8, 48), op.ret)
      .fn('nested', scaled, 0x8b234908, change(8, 48), op.ret)
      .fn('multiply', op.movz(6, 24), 0x9b067c28, 0x8b080008, change(8, 48), op.ret)
      .fn('fused', op.movz(6, 24), 0x9b060028, change(8, 48), op.ret)
      .fn('minusStride', op.movz(6, 24), 0x9b068028, change(8, 48), op.ret)
      .fn('lsl', 0xd37ef428, 0x8b080008, change(8, 48), op.ret)
      .fn('compound', 0x937f7c23, 0x8b21c063, 0x8b030c08, change(8, 48), op.ret)
      .fn('rawGlobal', op.adrp(0, STATE), 0x8b010008, change(8, 48), op.ret)
      .fn('direct', 0xb861d809, add(9, 9, 2), 0xb821d809, op.ret)
      .fn('otherIndex', 0xb861d809, add(9, 9, 2), 0xb823d809, op.ret)
      .fn('otherBase', 0xb861d809, add(9, 9, 2), 0xb821d869, op.ret)
      .fn('otherSign', 0xb861d809, add(9, 9, 2), 0xb8215809, op.ret)
      .fn('otherStride', split, op.ldrw(9, 8, 48), add(9, 9, 2), 0x937d7c28, 0x8b080008, op.strw(9, 8, 48), op.ret)
      .fn('global', op.adrp(0, STATE), scaled, change(8, 0), op.ret)
      .fn('reader', op.adrp(0, STATE), scaled, op.ldrw(1, 8, 0), p.literalKey('Score'), op.bl('helper'), op.ret)
      .fn('unrelated', change(0, 0), op.ret);
  });
  assert.equal(shapes.clamp?.detail.subtracts, true, 'bic after sub preserves direction');
  assert.equal(writes.clamp.off, 76);
  for (const name of ['split', 'nested', 'multiply', 'fused', 'minusStride', 'lsl', 'compound', 'rawGlobal', 'direct', 'global']) assert.equal(writes[name]?.mod & 3, 1, name);
  for (const name of ['otherBase', 'otherIndex', 'otherSign', 'otherStride']) {
    assert.ok(writes[name], name);
    assert.equal(writes[name].mod & 15, 0, name);
  }
  assert.equal(writes.global.root, STATE);
  assert.deepEqual(Object.keys(await rank('score')), ['global']);
});

test('REG-MEMBER-SPILL only unanimous, unescaped and intact spills survive', async () => {
  const blr = 0xd63f0100;
  const { shapes } = await scan(p => {
    const spill = (name, ...body) => p.fn(name, op.subSp(64), op.str(0, 31, 16), op.strw(2, 31, 32), body,
      op.ldr(8, 31, 16), op.ldrw(2, 31, 32), change(8, 48), op.addSp(64), op.ret);
    spill('direct', op.bl('helper'));
    spill('indirect', blr);
    spill('join', op.cbz(3, 2), blr);
    p.fn('pair', op.subSp(64), 0xa90103e3, op.strw(2, 31, 32), blr, 0xa94153f3,
      op.ldrw(2, 31, 32), change(20, 48), op.addSp(64), op.ret);
    spill('loop', blr, 0xb5ffffe3); // cbnz x3,-4
    spill('escape', op.add(0, 31, 16), blr);
    spill('stored', op.add(9, 31, 16), op.str(9, 3, 8), blr);
    spill('indexed', 0x8b2163e0, blr); // add x0,sp,x1
    spill('overlap', op.strb(3, 31, 19), blr);
    spill('changed', op.cbz(3, 2), op.str(4, 31, 16));
    p.fn('loopWrite', op.subSp(64), op.str(0, 31, 16), op.ldr(8, 31, 16), change(8, 48),
      op.str(4, 31, 16), 0xb5ffff63, op.addSp(64), op.ret);
  });
  for (const name of ['direct', 'indirect', 'join', 'pair', 'loop']) assert.equal(shapes[name]?.detail.adds, true, name);
  for (const name of ['escape', 'stored', 'indexed', 'overlap', 'changed', 'loopWrite'])
    assert.ok(!shapes[name]?.detail.adds, name);
});

test('REG-MEMBER-FMA accumulator and negated factors keep the argument direction', async () => {
  const { shapes, writes } = await scan(p => {
    const real = (name, ...ops) => p.fn(name, op.ldrs(3, 0, 48), ops, op.strs(3, 0, 48), op.ret);
    real('plus', 0x1f010c03);
    real('right', 0x1f010d43);
    p.fn('minus', 0xfd401803, 0x1e22c000, 0x1f418c03, 0xfd001803, op.ret);
    real('negate', 0x1e214000, 0x1e202863);
    real('negAcc', 0x1f210c03);
    real('negBoth', 0x1f218c03);
    real('product', 0x1e210803);
  });
  assert.equal(shapes.plus?.detail.adds, true);
  assert.equal(shapes.right?.detail.adds, true);
  assert.equal(shapes.minus?.detail.subtracts, true);
  assert.equal(shapes.negate?.detail.subtracts, true);
  assert.equal(shapes.negate.detail.adds, false);
  assert.equal(writes.plus.mod & 9, 9);
  assert.equal(writes.minus.mod & 10, 10);
  for (const name of ['negAcc', 'negBoth', 'product']) {
    assert.ok(!shapes[name]?.detail.adds && !shapes[name]?.detail.subtracts);
    assert.equal(writes[name].mod & 3, 0);
  }
});

test('REG-MEMBER-ARMOR-SYNONYM amount questions and generic label words', async () => {
  for (const label of ['アーマー', '防具', '装甲', 'armor', 'armour']) assert.deepEqual(quantitiesOf(compileGoal(label).goal), ['armor'], label);
  const goal = compileGoal('アーマー').goal;
  assert.equal(goal.id, 'defense');
  assert.equal(asksForAmount(goal), true);
  assert.deepEqual(quantitiesOf(compileGoal('time').goal), []);
  const { index } = await scan(p => p.fn('words', ...['hullMassLeft', 'fatigue', 'armour'].map(s => p.literalKey(s)), op.ret));
  for (const id of ['hp', 'stamina', 'armor']) assert.equal(index.labels.get(id)?.length, 1, id);
});

test('REG-MEMBER-GOT-STRING unique global pointers carry keys, reused buffers do not', async () => {
  const build = reuse => scan(p => {
    const got = r => [op.adrp(r, STATE), op.ldr(r, r, 256)];
    const init = text => {
      const addr = p.text(text);
      p.fn(text, got(0), op.adrp(1, addr), op.add(1, 1, Number(addr & 4095n)), op.bl('helper'), op.ret);
    };
    init('money');
    if (reuse) init('food');
    p.fn('get', op.ret).fn('set', op.ret)
      .fn('update', op.mov(19, 2), got(1), op.bl('get'), add(2, 0, 19), got(1), op.bl('set'), op.ret);
  });
  const good = await build(false), bad = await build(true);
  assert.equal((await good.rank('money')).update?.keyed, true);
  assert.equal(good.index.addresses.has(Number(STATE) + 240), false, 'adjacent GOT entries stay independent');
  assert.equal(bad.index.addresses.has(Number(STATE) + 256), false);
  assert.deepEqual(await bad.rank('money'), {});
  assert.deepEqual(await bad.rank('food'), {});
});

test('REG-MEMBER-DELEGATE bounded callers inherit weaker hints and never identify the quantity', async () => {
  const { rank, shapes } = await scan(p => show(p, 48)
    // The focused caller passes a subobject at +16, so it needs a label at +64.
    .fn('showPart', op.ldrw(1, 0, 64), p.literalKey('Score'), op.bl('helper'), op.ret)
    .fn('leaf', change(0, 48), op.ret)
    .fn('tail', tail('leaf'))
    .fn('focused', op.add(0, 0, 16), op.bl('tail'), op.ret)
    .fn('wide', op.mov(19, 0), Array(7).fill(op.bl('helper')), op.mov(0, 19), tail('leaf'))
    .fn('virtual', op.add(0, 0, 16), 0xd63f0100, op.ret)
    .fn('third', tail('focused')));
  const rows = await rank('score');
  for (const found of [rows, shapes]) {
    assert.ok(found.leaf.points > found.tail?.points && found.tail.points > found.focused?.points);
    for (const name of ['wide', 'virtual', 'third']) assert.equal(found[name], undefined, name);
  }
  assert.equal(rows.focused.delegated, true);
  assert.equal(shapes.tail.detail.delegated, true);
  for (const code of ['fn-field-label', 'fn-value-form']) {
    assert.equal(evidenceInfo(code).kind, 'inference');
    assert.equal(isIdentifying(code), false);
  }
  assert.match(reasonText({ code:'value-form', detail:shapes.tail.detail }), /unknown|不明|未確認/i);
});

test('REG-MEMBER-DELEGATE constant selectors and subobjects use the effective offset', async () => {
  const { rank } = await scan(p => show(p, 80)
    .fn('indexed', 0x8b21d008, change(8, 48), op.ret) // add x8,x0,w1,sxtw #4
    .fn('two', op.movw(1, 2), tail('indexed'))
    .fn('thunk', tail('indexed'))
    .fn('through', op.movw(1, 2), tail('thunk'))
    .fn('three', op.movw(1, 3), tail('indexed'))
    .fn('plain', change(0, 48), op.ret)
    .fn('part', op.add(0, 0, 32), op.bl('plain'), op.ret)
    .fn('other', op.add(0, 0, 16), op.bl('plain'), op.ret));
  const rows = await rank('score');
  assert.ok(rows.indexed?.points > rows.two?.points);
  assert.ok(rows.two.points > rows.through?.points);
  assert.ok(rows.plain?.points > rows.part?.points);
  assert.equal(rows.three, undefined);
  assert.equal(rows.other, undefined);
});

test('AUTO_WASM_REQUIRED when the automatic member engine is absent', async () => {
  const before = globalThis.HEX_ENGINE;
  try {
    globalThis.HEX_ENGINE = 'js';
    const input = new Program().fn('read', op.ldrw(1, 0, 32), op.ret).build();
    await assert.rejects(collectFieldLabels({ ...input, automatic:true }), { code:'AUTO_WASM_REQUIRED' });
    assert.equal(await collectFieldLabels(input), null);
  } finally {
    if (before === undefined) delete globalThis.HEX_ENGINE;
    else globalThis.HEX_ENGINE = before;
  }
});

test('REG-MEMBER-CORPUS stock training3d evaluator can emit an aggregate-only report', async t => {
  const { mkdtempSync, mkdirSync, writeFileSync, readFileSync, rmSync } = await import('node:fs');
  const { tmpdir } = await import('node:os');
  const { join } = await import('node:path');
  const { createHash } = await import('node:crypto');
  const { spawnSync } = await import('node:child_process');
  const dir = mkdtempSync(join(tmpdir(), 'member-corpus-'));
  t.after(() => rmSync(dir, { recursive:true, force:true }));
  const set = 'training3d', name = 'private-sample', label = 'hidden-label';
  const file = join(dir, set, name), fixture = join(dir, 'fixture.json'), out = join(dir, 'out.json');
  mkdirSync(join(dir, set));
  writeFileSync(file, '');
  writeFileSync(file + '.json', '{}');
  const sha256 = createHash('sha256').update('').digest('hex');
  writeFileSync(fixture, JSON.stringify({ apps:[{ set, name, sha256, questions:[{ label, functions:['private-function'] }] }] }));
  writeFileSync(join(dir, name + '.res'), JSON.stringify({ engine:'test', rows:[{ id:'q0.private-function', rank:2 }] }));
  const args = ['scripts/eval-pinpoint-corpus.mjs', '--set', set, '--corpus', dir, '--fixture', fixture, '--results', dir, '--out', out];
  const result = spawnSync(process.execPath, [...args, '--blind-summary'], { encoding:'utf8' });
  assert.equal(result.status, 0, result.stderr);
  const report = readFileSync(out, 'utf8');
  assert.doesNotMatch(report + result.stdout + result.stderr, /private-sample|hidden-label|private-function/);
  assert.equal(JSON.parse(report).totals.manual.top3, 1);
  assert.equal(JSON.parse(report).questions, undefined);
  const full = spawnSync(process.execPath, args, { encoding:'utf8' });
  assert.equal(full.status, 0);
  assert.equal(JSON.parse(readFileSync(out)).questions[0].label, label);
});

test('REG-MEMBER-DELEGATE the investigation panel attributes an inferred change to the callee', async () => {
  const { formatCandidateReason } = await import('../js/ui/panels/investigation.js');
  const { lang, setLang } = await import('../js/i18n.js');
  const previous = lang();
  try {
    for (const language of ['ja', 'en']) {
      setLang(language);
      for (const code of ['field-label', 'value-form']) {
        const reason = { code, detail:{ label:'Score', delegated:true } };
        const text = formatCandidateReason(reason);
        assert.match(text, language === 'ja' ? /呼び出し先/ : /calls/);
        assert.match(text, code === 'field-label' ? /推定|infer/ : /不明|unknown/);
        assert.equal(text, reasonText(reason));
      }
    }
  } finally { setLang(previous); }
});

test('REG-MEMBER-DELEGATE many wrappers cannot crowd direct writers out of the bounded shortlist', async () => {
  const { shapes } = await scan(p => {
    p.fn('leaf', change(0, 48), op.ret);
    for (let i = 0; i < 9; ++i) p.fn('direct' + i, change(0, 48), op.ret);
    for (let i = 0; i < 54; ++i) p.fn('writer' + i, op.strw(1, 0, 48), op.ret);
    for (let i = 0; i < 70; ++i) p.fn('relay' + i, tail('leaf'));
  });
  assert.equal(Object.keys(shapes).length, 64);
  assert.ok(shapes.leaf.points > shapes.relay0?.points);
  assert.ok(Object.keys(shapes).filter(x => x.startsWith('writer')).length >= 50);
  assert.ok(shapes.writer49);
});

test('T1-B2 REG-MEMBER-INDEXED index width and memory generations matter', async () => {
  const { writes } = await scan(p => {
    const address = 0x8b010808; // add x8,x0,x1,lsl #2
    const pair = (name, before, between) => p.fn(name, before, address, op.ldrw(9, 8, 48),
      add(9, 9, 2), between, address, op.strw(9, 8, 48), op.ret);
    const reload = op.ldr(1, 0, 16);
    p.fn('loadedBase', op.ldr(0, 0, 16), address, change(8, 48), op.ret);
    pair('same', [], op.mov(1, 1));
    pair('truncate', [], 0x2a0103e1); // mov w1,w1
    pair('reload', reload, reload);
    pair('overwrite', reload, [op.str(3, 0, 16), reload]);
    pair('overlap', reload, [op.strb(3, 0, 21), reload]);
  });
  for (const name of ['loadedBase', 'same', 'reload']) assert.equal(writes[name].mod & 3, 1, name);
  for (const name of ['truncate', 'overwrite', 'overlap']) assert.equal(writes[name].mod & 3, 0, name);
});

test('T1-B3 REG-MEMBER-SPILL uncertain SP and conditional aliases cannot protect spills', async () => {
  const { shapes } = await scan(p => {
    const spill = (name, base, ...body) => p.fn(name, op.subSp(64), op.add(29, 31, 0),
      op.str(0, 31, 16), op.strw(2, 31, 32), body, op.ldr(8, base, 16), op.ldrw(2, base, 32),
      change(8, 48), op.addSp(64), op.ret);
    spill('dynamic', 31, 0xcb2363ff); // sub sp,sp,x3
    spill('uncertain', 29, op.add(31, 3, 0), op.bl('helper'));
    spill('unknownStore', 29, op.add(31, 3, 0), op.str(4, 31, 16));
    spill('select', 29, op.add(9, 31, 16), 0x9a830120, op.bl('helper')); // csel x0,x9,x3,eq
    spill('joinAlias', 29, op.cbz(3, 2), op.add(0, 31, 16), op.bl('helper'));
    spill('flags', 29, 0xeb2363ff, op.bl('helper')); // cmp sp,x3
  });
  assert.equal(shapes.flags?.detail.adds, true);
  for (const name of ['dynamic', 'uncertain', 'unknownStore', 'select', 'joinAlias'])
    assert.ok(!shapes[name]?.detail.adds, name);
});

test('T1-B4 REG-MEMBER-FMA absolute values and mixed signs lose definite negation', async () => {
  const { shapes, writes } = await scan(p => {
    const real = (name, ...ops) => p.fn(name, op.ldrs(3, 0, 48), ops, 0x1e202863, op.strs(3, 0, 48), op.ret);
    real('absolute', 0x1e214000, 0x1e20c000); // fneg s0,s0; fabs s0,s0
    real('mixed', op.cbz(1, 2), 0x1e214000);
  });
  assert.equal(writes.absolute.mod & 3, 1);
  assert.ok(!shapes.absolute?.detail.subtracts);
  assert.equal(writes.mixed.mod & 3, 0);
  assert.ok(!shapes.mixed?.detail.adds && !shapes.mixed?.detail.subtracts);
});

test('T1-B5 REG-MEMBER-DELEGATE a direct match cannot override a conflicting offset', async () => {
  const { rank } = await scan(p => show(p, 48)
    .fn('indexed', 0x8b21d008, change(8, 48), op.ret)
    .fn('zero', op.movw(1, 0), tail('indexed'))
    .fn('one', op.movw(1, 1), tail('indexed'))
    .fn('callOne', op.mov(0, 0), op.movw(1, 1), op.bl('indexed'), op.ret)
    .fn('callZero', op.mov(0, 0), op.movw(1, 0), op.bl('indexed'), op.ret)
    .fn('two', op.movw(1, 2), tail('indexed'))
    .fn('thunk', tail('indexed'))
    .fn('through', op.movw(1, 1), tail('thunk'))
    .fn('plain', change(0, 48), op.ret)
    .fn('part', op.add(0, 0, 16), op.bl('plain'), op.ret));
  const rows = await rank('score');
  assert.ok(rows.indexed.points > rows.zero?.points);
  assert.ok(rows.indexed.points > rows.callZero?.points);
  for (const name of ['one', 'two', 'through', 'part', 'callOne']) assert.equal(rows[name], undefined, name);
});

test('T1-B6 REG-MEMBER-GOT-STRING the pointer slot and pointee are distinct keys in one batch', async () => {
  const build = direct => scan(p => {
    const slot = r => [op.adrp(r, STATE), op.add(r, r, 256)];
    const got = r => [op.adrp(r, STATE), op.ldr(r, r, 256)];
    const init = (key, text) => {
      const addr = p.text(text);
      p.fn(text, key(0), op.adrp(1, addr), op.add(1, 1, Number(addr & 4095n)), op.bl('helper'), op.ret);
    };
    init(got, 'money');
    if (direct) init(slot, 'food');
    p.fn('get', op.ret).fn('set', op.ret);
    const update = (name, key) => p.fn(name, op.mov(19, 2), key(1), op.bl('get'),
      add(2, 0, 19), key(1), op.bl('set'), op.ret);
    update('loaded', got);
    update('literal', slot);
    p.fn('both', got(1), slot(4), op.bl('get'), op.movw(2, 1), op.ret);
  });
  for (const direct of [false, true]) {
    const { rank } = await build(direct);
    const rows = await rank('money');
    assert.equal(rows.loaded?.keyed, true);
    assert.equal(rows.literal, undefined);
    if (direct) {
      const other = await rank('food');
      assert.equal(other.literal?.keyed, true);
      assert.equal(other.loaded, undefined);
    }
  }
});

test('T1-B7 REG-MEMBER-CORPUS mixed selections and malformed inputs fail closed', async t => {
  const { mkdtempSync, mkdirSync, writeFileSync, readFileSync, rmSync, existsSync } = await import('node:fs');
  const { tmpdir } = await import('node:os');
  const { join } = await import('node:path');
  const { createHash } = await import('node:crypto');
  const { spawnSync } = await import('node:child_process');
  const dir = mkdtempSync(join(tmpdir(), 'private-path-'));
  t.after(() => rmSync(dir, { recursive:true, force:true }));
  const fixture = join(dir, 'private-fixture.json'), out = join(dir, 'private-report.json');
  const compare = join(dir, 'private-comparison.json');
  const sha256 = createHash('sha256').update('').digest('hex');
  const apps = ['training3d', 'holdout', 'holdout2', 'holdout3d'].map((set, i) => {
    const name = i ? 'private-app-' + i : 'public-sample';
    mkdirSync(join(dir, set));
    const file = join(dir, set, name);
    writeFileSync(file, '');
    writeFileSync(file + '.json', '{}');
    writeFileSync(join(dir, name + '.res'), JSON.stringify({ engine:'private-engine', rows:[{ id:'q0.hidden-function', rank:2 }] }));
    return { set, name, sha256, questions:[{ label:'secret-label', functions:['hidden-function'] }] };
  });
  writeFileSync(fixture, JSON.stringify({ apps }));
  const args = ['scripts/eval-pinpoint-corpus.mjs', '--corpus', dir, '--fixture', fixture, '--results', dir, '--root', dir, '--out', out];
  const run = (...options) => {
    rmSync(out, { force:true });
    const result = spawnSync(process.execPath, [...args, ...options], { encoding:'utf8' });
    const report = existsSync(out) ? readFileSync(out, 'utf8') : '';
    return { status:result.status, report, all:result.stdout + result.stderr + report };
  };
  const blind = (status, ...options) => {
    const result = run(...options);
    assert.equal(result.status, status);
    assert.doesNotMatch(result.all, /private-|secret-label|hidden-function|public-sample/);
    if (status === 2) assert.equal(result.report, '');
    else assert.equal(JSON.parse(result.report).questions, undefined);
    return result;
  };
  assert.equal(JSON.parse(blind(0, '--set', 'all').report).totals.manual.top3, 4);
  for (const { set, name } of apps.slice(1)) {
    blind(0, '--set', set);
    blind(0, '--set', 'all', '--only', name);
  }
  blind(2, '--set', 'all', '--only', 'private-app-3,private-unknown');
  const selected = run('--set', 'all', '--only', 'public-sample');
  assert.equal(JSON.parse(selected.report).questions[0].app, 'public-sample');
  writeFileSync(compare, '{"root":"private-comparison"}');
  blind(0, '--set', 'all', '--compare', compare);
  const malformed = '{"private-app":"secret-label", hidden-function}';
  writeFileSync(compare, malformed);
  blind(2, '--set', 'all', '--compare', compare);
  blind(2, '--set', 'training3d', '--blind-summary', '--compare', compare);
  writeFileSync(join(dir, 'private-app-3.res'), malformed);
  blind(1, '--set', 'all', '--only', 'private-app-3');
  writeFileSync(fixture, malformed);
  blind(2, '--set', 'all');
  blind(2, '--set', 'holdout2');
  blind(2, '--set', 'training3d', '--blind-summary');
});

test('T1-B2 possible stack aliases and GP width changes break index identity', async () => {
  const { writes } = await scan(p => {
    const address = 0x8b010808, reload = op.ldr(1, 0, 16);
    const pair = (name, before, between) => p.fn(name, op.subSp(64), before, address,
      op.ldrw(9, 8, 48), add(9, 9, 2), between, address, op.strw(9, 8, 48), op.addSp(64), op.ret);
    pair('select', reload, [op.add(5, 31, 16), 0x9a8000a5, op.str(3, 5, 16), reload]);
    pair('join', reload, [op.mov(5, 0), op.cbz(3, 2), op.add(5, 31, 16), op.str(3, 5, 16), reload]);
    pair('private', reload, [op.str(3, 31, 16), reload]);
    pair('word', op.ldrw(1, 0, 16), 0xb9801001); // ldrsw x1,[x0,#16]
    pair('half', 0x79402001, 0x79802001);
    pair('byte', 0x39404001, 0x39c04001);
    pair('signedWidth', 0x39c04001, 0x39804001);
    pair('sameSigned', 0xb9801001, 0xb9801001);
    pair('narrow', [], [op.strw(1, 31, 16), op.ldrw(1, 31, 16)]);
    pair('signedSpill', [], [op.strw(1, 31, 16), 0xb98013e1]);
    pair('wide', [], [op.str(1, 31, 16), op.ldr(1, 31, 16)]);
    pair('selectW', [], 0x1a810021);
    pair('selectX', [], 0x9a810021);
    p.fn('signedField', 0xb9803009, add(9, 9, 2), op.strw(9, 0, 48), op.ret);
  });
  for (const name of ['private', 'sameSigned', 'wide', 'selectX', 'signedField'])
    assert.equal(writes[name].mod & 3, 1, name);
  for (const name of ['select', 'join', 'word', 'half', 'byte', 'signedWidth', 'narrow', 'signedSpill', 'selectW'])
    assert.equal(writes[name].mod & 3, 0, name);
});

test('T1-B3 indirect results, freed slots and loop aliases invalidate private spills', async () => {
  const { writes, shapes } = await scan(p => {
    p.fn('result', op.str(3, 8, 0), op.str(31, 8, 8), op.str(31, 8, 16), op.ret)
      .fn('reuse', op.subSp(64), op.str(3, 31, 16), op.addSp(64), op.ret);
    const spill = (name, ...body) => p.fn(name, op.subSp(64), op.str(0, 31, 16), op.strw(2, 31, 48),
      body, op.ldr(8, 31, 16), op.ldrw(2, 31, 48), change(8, 48), op.addSp(64), op.ret);
    spill('x8', op.add(8, 31, 16), op.bl('result'));
    spill('dead', op.addSp(64), op.bl('reuse'), op.subSp(64));
    spill('live', op.bl('reuse'));
    spill('boundary', op.addSp(16), op.bl('reuse'), op.subSp(16));
    const loop = (name, before, ...body) => p.fn(name, op.subSp(64), op.str(0, 31, 16), before,
      op.ldr(8, 31, 16), change(8, 48), body, 0xb5ffff43, op.addSp(64), op.ret);
    loop('alias', op.add(19, 31, 16), op.mov(10, 19), op.str(3, 10, 0));
    // Save an alias with FMOV D8,X10 and restore it with FMOV X10,D8.
    loop('fpAlias', [op.add(10, 31, 16), 0x9e670148, op.mov(10, 3)], 0x9e66010a, op.str(3, 10, 0));
    loop('formed', [], op.add(10, 31, 0), op.str(3, 10, 16));
    loop('logicalSP', [], 0x927cec1f, op.nop); // and sp,x0,#-16
    loop('disjoint', [], op.str(3, 31, 32), op.nop);
  });
  for (const name of ['live', 'boundary', 'disjoint']) assert.equal(writes[name]?.mod & 3, 1, name);
  for (const name of ['x8', 'dead', 'alias', 'fpAlias', 'formed', 'logicalSP']) {
    assert.ok(!writes[name], name);
    assert.ok(!shapes[name]?.detail.adds, name);
  }
});

test('T1-B4 transformed accumulators lose direction and products use both signs', async () => {
  const { writes, shapes } = await scan(p => {
    const real = (name, ...ops) => p.fn(name, op.ldrs(3, 0, 48), ops, op.strs(3, 0, 48), op.ret);
    const plus = 0x1e202863, neg = 0x1e214063, mul = 0x1e210800;
    real('negFinal', plus, neg);
    real('absFinal', plus, 0x1e20c063);
    real('mulFinal', plus, 0x1e210863);
    real('negField', neg, plus);
    real('mixedAcc', neg, 0x1f010c03);
    // A magnitude used as a factor is not a transformed accumulator.
    real('magnitude', op.ldrs(1, 0, 16), 0x1e20c021, 0x1f018c03);
    real('productFactor', op.ldrs(1, 0, 16), 0x1e20c021, 0x1e220821, 0x1f018c03);
    real('mixedProduct', op.ldrs(1, 0, 16), op.cbz(1, 2), 0x1e214042, 0x1e220821, 0x1f018c03);
    real('mixedMul', op.cbz(1, 2), 0x1e214021, mul, plus);
    real('negFactor', 0x1e214021, mul, plus);
    real('twoNeg', 0x1e214000, 0x1e214021, mul, plus);
    real('twice', 0x1e214000, 0x1e214000, plus);
  });
  for (const name of ['negFinal', 'absFinal', 'mulFinal', 'negField', 'mixedAcc', 'mixedProduct', 'mixedMul']) {
    assert.equal(writes[name].mod & 7, 0, name);
    assert.ok(!shapes[name]?.detail.adds && !shapes[name]?.detail.subtracts, name);
  }
  for (const name of ['magnitude', 'productFactor']) {
    assert.equal(writes[name].mod & 3, 2, name);
    assert.equal(shapes[name]?.detail.subtracts, true, name);
  }
  assert.equal(writes.negFactor.mod & 3, 2);
  assert.equal(shapes.negFactor?.detail.subtracts, true);
  for (const name of ['twoNeg', 'twice']) assert.equal(writes[name].mod & 3, 1, name);
});

test('T1-B5 selector bounds and forwarding survive scan, packing and ranking', async () => {
  for (const addr of [0x8b011008, 0x8b21d008, 0x8b215008, 0x8b217008, 0x8b21f008, 0x8b010008, 0x8b011c08]) {
    const { rank } = await scan(p => show(p, 48)
      .fn('leaf', addr, change(8, 48), op.ret)
      .fn('zero', op.movw(1, 0), tail('leaf'))
      .fn('one', op.movw(1, 1), tail('leaf'))
      .fn('two', op.movw(1, 2), tail('leaf'))
      .fn('large', op.movw(1, 64), tail('leaf'))
      .fn('forward', op.nop, tail('leaf'))
      .fn('outer', op.movw(1, 1), tail('forward'))
      .fn('outerZero', op.movw(1, 0), tail('forward'))
      .fn('replace', op.mov(1, 3), tail('leaf'))
      .fn('lost', op.movw(1, 1), tail('replace'))
      .fn('override', op.movw(1, 1), tail('zero'))
      .fn('thunk', tail('leaf'))
      .fn('outerThunk', op.movw(1, 1), tail('thunk'))
      .fn('callZero', op.mov(0, 0), op.movw(1, 0), op.bl('leaf'), op.ret)
      .fn('callOne', op.mov(0, 0), op.movw(1, 1), op.bl('leaf'), op.ret));
    const rows = await rank('score');
    for (const name of ['zero', 'forward', 'outerZero', 'override', 'thunk', 'callZero'])
      assert.ok(rows.leaf?.points > rows[name]?.points, name);
    for (const name of ['one', 'two', 'large', 'outer', 'lost', 'outerThunk', 'callOne'])
      assert.equal(rows[name], undefined, name);
  }
});

test('T1-B5 compose displacements, reject unsupported scales and preserve unindexed amounts', async () => {
  for (const off of [64, 80]) {
    const { rank } = await scan(p => show(p, off)
      .fn('leaf', change(0, 48), op.ret)
      .fn('forward', op.add(0, 0, 16), tail('leaf'))
      .fn('outer', op.add(0, 0, 16), tail('forward')));
    const rows = await rank('score');
    assert.ok(rows.leaf);
    assert.equal(!!rows.forward, off === 64);
    assert.equal(!!rows.outer, off === 80);
  }
  const { rank } = await scan(p => show(p, 48)
    .fn('unscaled', op.ldrw(9, 0, 48), add(9, 9, 1), op.strw(9, 0, 48), op.ret)
    .fn('unit', op.movw(1, 1), tail('unscaled'))
    .fn('large', op.movw(1, 64), tail('unscaled'))
    .fn('unsupported', 0x8b012008, change(8, 48), op.ret) // lsl #8
    .fn('fused', op.movz(6, 24), 0x9b060028, change(8, 48), op.ret)
    .fn('wrongFused', op.movw(1, 1), tail('fused'))
    .fn('nested', 0x8b011008, 0x8b030908, change(8, 48), op.ret)
    .fn('wrongNested', op.movw(1, 1), tail('nested'))
    .fn('unknownScale', op.movw(1, 1), tail('unsupported'))
    .fn('otherObject', op.mov(0, 3), tail('unscaled'))
    .fn('displaced', op.add(0, 0, 16), tail('otherObject')));
  const rows = await rank('score');
  assert.ok(rows.unscaled.points > rows.unit?.points && rows.large?.points > 0);
  assert.ok(rows.fused && rows.nested && rows.unsupported);
  assert.equal(rows.wrongFused, undefined);
  assert.equal(rows.wrongNested, undefined);
  assert.equal(rows.unknownScale, undefined);
  assert.equal(rows.displaced, undefined);
});

test('#10229/5077962409 reload of X0 prepares the same ordinary call as a temporary', async () => {
  const { rank } = await scan(p => {
    show(p, 48).fn('leaf', change(0, 48), op.ret);
    const caller = (name, ...reload) => p.fn(name, op.subSp(64), op.str(0, 31, 16), op.bl('helper'),
      reload, op.bl('leaf'), op.addSp(64), op.ret);
    caller('direct', op.ldr(0, 31, 16));
    caller('temporary', op.ldr(8, 31, 16), op.mov(0, 8));
    caller('missing');
    caller('otherSlot', op.ldr(0, 31, 24));
  });
  const rows = await rank('score');
  assert.ok(rows.temporary?.delegated);
  assert.equal(rows.direct?.points, rows.temporary.points);
  assert.equal(rows.missing, undefined);
  assert.equal(rows.otherSlot, undefined);
});

test('#10229/5077962425 constant scaled index selects the effective field', async () => {
  for (const off of [48, 52]) {
    const { writes, rank } = await scan(p => show(p, off)
      .fn('leaf', op.add(8, 0, 48), op.movw(3, 1), 0xb8637909, add(9, 9, 2), 0xb8237909, op.ret));
    assert.equal(writes.leaf.off, 52);
    assert.equal(writes.leaf.mod & 3, 1);
    assert.equal(!!(await rank('score')).leaf, off === 52);
  }
});

test('#10229/5077962433 a dynamic X2 index preserves the X0 subobject displacement', async () => {
  for (const off of [48, 64, 80]) {
    const { rank } = await scan(p => show(p, off)
      .fn('leaf', 0x8b020808, change(8, 48), op.ret) // add x8,x0,x2,lsl #2
      .fn('part', op.add(0, 0, 16), tail('leaf'))
      .fn('outer', op.add(0, 0, 16), tail('part'))
      .fn('other', 0x8b020868, change(8, 48), op.ret) // add x8,x3,x2,lsl #2
      .fn('unproven', op.add(0, 0, 16), tail('other')));
    const rows = await rank('score');
    assert.equal(!!rows.part, off === 64);
    assert.equal(!!rows.outer, off === 80);
    assert.equal(rows.unproven, undefined);
  }
});

test('T1-B5 register-offset loads and stores specialize the same way as shifted ADD', async () => {
  for (const option of [2, 3, 6, 7]) {
    const { rank } = await scan(p => show(p, 52)
      .fn('leaf', op.add(8, 0, 48), 0xb8611909 | option << 13, add(9, 9, 2), 0xb8211909 | option << 13, op.ret)
      .fn('one', op.movw(1, 1), tail('leaf'))
      .fn('zero', op.movw(1, 0), tail('leaf')));
    const rows = await rank('score');
    assert.ok(rows.leaf?.points > rows.one?.points, String(option));
    assert.equal(rows.zero, undefined);
  }
  const { rank } = await scan(p => show(p, 48 + 63 * 128)
    .fn('leaf', 0x8b011c08, change(8, 48), op.ret)
    .fn('maximum', op.movw(1, 63), tail('leaf'))
    .fn('outside', op.movw(1, 64), tail('leaf')));
  const rows = await rank('score');
  assert.ok(rows.leaf?.points > rows.maximum?.points);
  assert.equal(rows.outside, undefined);
});

test('T1-B2 transformed selects and FP truncations cannot reuse a full-width index', async () => {
  const { writes, index } = await scan(p => {
    const addr = 0x8b010808, toD = 0x9e670024, fromD = 0x9e660081;
    const pair = (name, before, ...ops) => p.fn(name, op.subSp(64), before, addr, op.ldrw(9, 8, 48),
      add(9, 9, 2), ops, addr, op.strw(9, 8, 48), op.addSp(64), op.ret);
    pair('cinc', [], 0x9a811421);
    pair('cinv', [], 0xda811021);
    pair('cneg', [], 0xda811421);
    pair('knownInc', op.movz(1, 1), 0x9a811421);
    pair('cset', op.movz(1, 0), 0x9a9f17e1);
    pair('single', [], 0x1e270024, fromD);
    pair('knownTrunc', [op.movz(1, 1), op.movk(1, 1, 32)], 0x1e270024, fromD);
    pair('moveS', [], toD, 0x1e204084, fromD);
    pair('moveH', [], toD, 0x1ee04084, fromD);
    pair('moveD', [], toD, 0x1e604084, fromD);
    pair('spillS', [], toD, op.strs(4, 31, 16), op.ldrs(4, 31, 16), fromD);
    pair('spillD', [], toD, 0xfd000be4, 0xfd400be4, fromD);
    pair('fcvt', [], toD, 0x1e624084, fromD);
    pair('signed', [], 0x9e620024, 0x9e780081);
    pair('unsigned', [], 0x9e630024, 0x9e790081);
    pair('orrW', [], 0x2a1f0021);
    pair('orrX', [], 0xaa1f0021);
    pair('orrSelf', [], 0xaa010021);
    pair('orrShift', [], 0xaa010421);
    p.fn('leaf', change(0, 48), op.ret)
      .fn('conditional', op.movw(1, 0), 0x1a811421, tail('leaf'))
      .fn('conditionalBit', 0x1a9f17e1, tail('leaf'));
  });
  for (const name of ['moveD', 'spillD', 'orrX', 'orrSelf']) assert.equal(writes[name]?.mod & 3, 1, name);
  for (const name of ['cinc', 'cinv', 'cneg', 'knownInc', 'cset', 'single', 'knownTrunc', 'moveS', 'moveH',
    'spillS', 'fcvt', 'signed', 'unsigned', 'orrW', 'orrShift']) assert.equal(writes[name]?.mod & 3, 0, name);
  assert.equal(index.edges.count, 2);
  for (const at of [14, 30]) assert.equal(index.edges.view.getUint8(at), 0, 'unknown selector');
});

test('T1-B3 indirect results cover higher slots and transformed aliases remain visible', async () => {
  const { writes } = await scan(p => {
    p.fn('result', op.str(31, 8, 0), op.str(31, 8, 8), op.str(31, 8, 16), op.ret);
    const spill = (name, off, ...ops) => p.fn(name, op.subSp(64), op.str(0, 31, 16), op.add(10, 31, off),
      ops, op.bl('result'), op.ldr(8, 31, 16), change(8, 48), op.addSp(64), op.ret);
    for (const off of [0, 8, 16, 32]) spill('x8_' + off, off, op.add(8, 31, off));
    spill('orr', 16, 0xaa1f0148);
    spill('self', 16, 0xaa0a0148);
    spill('higher', 32, 0xaa1f0148);
    spill('higherSelf', 32, 0xaa0a0148);
    spill('right', 16, 0xaa0a0068);
    spill('xor', 16, 0xca1f0148);
    spill('and', 16, 0x8a030148);
    spill('ubfx', 16, 0xd3411548);
    spill('madd', 16, 0x9b032848);
    spill('sdiv', 16, 0x9aca0c28);
    spill('csinc', 16, 0x9a8a0468);
    spill('imm', 16, 0xd34a2468); // LSL X8,X3,#54 encodes 10 as immr
    spill('fpCall', 16, 0x9e670140); // FMOV D0,X10
    spill('fpPublish', 16, 0x9e670148, 0xfd000028); // FMOV D8,X10; STR D8,[X1]
    p.fn('loop', op.subSp(64), op.str(0, 31, 16), op.add(19, 31, 0), 0xaa1f0274, op.mov(19, 31),
      op.ldr(8, 31, 16), change(8, 48), op.mov(10, 20), op.str(3, 10, 16), 0xb5ffff43, op.addSp(64), op.ret);
  });
  for (const name of ['x8_32', 'higher', 'higherSelf', 'imm']) assert.equal(writes[name]?.mod & 3, 1, name);
  for (const name of ['x8_0', 'x8_8', 'x8_16', 'orr', 'self', 'right', 'xor', 'and', 'ubfx', 'madd',
    'sdiv', 'csinc', 'fpCall', 'loop']) assert.equal(writes[name], undefined, name);
  // The publication at [X1] remains visible. There is no subsequent update at +48.
  assert.deepEqual(writes.fpPublish, { off:0, root:0n, mod:32 });
});

test('T1-B4 split and fused products consume polarity even when a factor is a load', async () => {
  const { writes, shapes } = await scan(p => {
    const real = (name, ...ops) => p.fn(name, op.ldrs(3, 0, 48), ops, op.strs(3, 0, 48), op.ret);
    const factor = op.ldrs(1, 0, 16), magnitude = [factor, 0x1e20c021], neg = 0x1e214000;
    const mul = 0x1e210800, plus = 0x1e202863, minus = op.fsub(3, 3, 0);
    real('split', magnitude, neg, mul, plus);
    real('reversed', magnitude, neg, mul, 0x1e232803);
    real('fused', magnitude, neg, 0x1f010c03);
    real('load', factor, neg, mul, plus);
    real('subtractNeg', magnitude, neg, mul, minus);
    real('storeProduct', 0x1e210863);
    // The product in S3 is a negated load. It cannot be a positive accumulator.
    const negative = [0x1e214021, 0x1e210863];
    real('negLeft', negative, minus);
    real('bothNeg', negative, neg, plus);
    real('negAcc', negative, 0x1f010c03);
  });
  for (const name of ['split', 'reversed', 'fused', 'load']) {
    assert.equal(writes[name].mod, 10, name);
    assert.equal(shapes[name]?.detail.subtracts, true, name);
  }
  assert.equal(writes.subtractNeg.mod, 9);
  assert.equal(shapes.subtractNeg?.detail.adds, true);
  assert.ok(!shapes.storeProduct?.detail.adds && !shapes.storeProduct?.detail.subtracts);
  for (const name of ['storeProduct', 'negLeft', 'bothNeg', 'negAcc']) assert.equal(writes[name].mod, 8, name);
});

test('T1-B5 unrepresentable X0 displacement blocks both ranking hops', async () => {
  for (const off of [48, 64]) {
    const { index, input, rank, shapes } = await scan(p => show(p, off)
      .fn('leaf', change(0, 48), op.ret)
      .fn('forward', op.add(0, 0, 16), tail('leaf'))
      .fn('cancel', 0xd1004000, tail('forward'))
      .fn('minus', 0xd1004000, tail('leaf'))
      .fn('oversized', 0x91440400, tail('leaf'))
      .fn('variable', 0x8b020000, tail('leaf'))
      .fn('outer', tail('variable'))
      .fn('loaded', op.ldr(0, 0, 24), tail('leaf')));
    const rows = await rank('score'), flags = {}, { view, count } = index.edges;
    for (let i = 0; i < count * 16; i += 16) {
      const name = input.name(index.address(index.starts[view.getUint32(i, true)]));
      flags[name] = view.getUint8(i + 15);
    }
    for (const name of ['minus', 'oversized', 'variable', 'cancel']) assert.equal(flags[name], 0x63, name);
    for (const name of ['minus', 'oversized', 'variable', 'cancel', 'outer']) {
      assert.equal(rows[name], undefined, name);
      assert.equal(shapes[name], undefined, name);
    }
    assert.equal(flags.loaded, 0x23);
    assert.ok(rows.leaf && shapes.loaded);
    assert.equal(!!rows.loaded, off === 48);
    assert.equal(!!rows.forward, off === 64);
  }
});

test('T1-B2 only full-width scalar moves carry an unchanged 64-bit index', async () => {
  const toD = 0x9e670025, fromD = 0x9e6600a1; // X1 ↔ D5
  const cases = {
    readH:[toD, 0x9ee600a1], readHW:[toD, 0x1ee600a1], writeH:[0x9ee70025, fromD],
    upperRead:[toD, 0x9eae00a1], upperWrite:[0x9eaf0025, fromD],
    selectS:[toD, 0x1e250ca5, fromD], selectH:[toD, 0x1ee50ca5, fromD], selectD:[toD, 0x1e650ca5, fromD],
    negS:[toD, 0x1e2140a5, fromD], absS:[toD, 0x1e20c0a5, fromD],
    negD:[toD, 0x1e6140a5, fromD], absD:[toD, 0x1e60c0a5, fromD],
    minD:[toD, 0x1e6558a5, fromD], maxS:[toD, 0x1e2548a5, fromD],
    vector:[toD, 0x4ea51ca5, fromD],
  };
  const { writes, shapes } = await scan(p => {
    const addr = 0x8b01080b;
    const pair = (name, before, ops) => p.fn(name, before, addr, op.ldrw(12, 11, 48), add(12, 12, 2),
      ops, addr, op.strw(12, 11, 48), op.ret);
    for (const [name, ops] of Object.entries(cases)) pair(name, [], ops);
    pair('high16', op.movz(1, 1, 16), cases.readH);
    pair('constantNeg', op.movz(1, 8), cases.negD);
    pair('constantMin', op.movz(1, 8), cases.minD);
    pair('moveD', [], [toD, 0x1e6040a5, fromD]);
    pair('spillD', op.subSp(64), [toD, 0xfd000be5, 0xfd400be5, fromD, op.addSp(64)]);
  });
  for (const name of [...Object.keys(cases), 'high16', 'constantNeg', 'constantMin']) {
    assert.equal(writes[name]?.mod & 3, 0, name);
    assert.ok(!shapes[name]?.detail.adds, name);
  }
  for (const name of ['moveD', 'spillD']) assert.equal(writes[name]?.mod & 3, 1, name);
});

test('T1-B3 a stack pointer escapes at FP or SIMD entry even if its register is overwritten', async () => {
  const toD = 0x9e670149, copy = 0x4ea91d2b; // FMOV D9,X10 and MOV V11.16B,V9.16B
  const cases = {
    saved:[toD], overwrite:[toD, 0x9eaf0069], upper:[0x9eaf0149],
    resultCopy:[toD, copy, 0x9e660168], vectorArg:[toD, 0x4ea91d22],
    publish:[toD, copy, 0xfd00002b], dup:[0x4e080d49], ins:[0x4e181d49],
    signedFixed:[0x9e02ed49], unsigned:[0x9e630149],
  };
  const { writes, shapes } = await scan(p => {
    p.fn('result', op.str(31, 8, 0), op.str(31, 8, 8), op.str(31, 8, 16), op.ret);
    const spill = (name, ops) => p.fn(name, op.subSp(64), op.str(0, 31, 16), op.add(10, 31, 16),
      ops, op.bl('result'), op.ldr(11, 31, 16), change(11, 48), op.addSp(64), op.ret);
    for (const [name, ops] of Object.entries(cases)) spill(name, ops);
    spill('live', op.nop);
    spill('immediate', 0x4f00e549); // MOVI V9.16B,#10
    spill('higher', [op.add(10, 31, 32), toD]);
  });
  for (const name of Object.keys(cases)) {
    assert.notEqual(writes[name]?.off, 48, name);
    assert.ok(!shapes[name]?.detail.adds, name);
  }
  assert.deepEqual(writes.publish, { off:0, root:0n, mod:32 });
  for (const name of ['live', 'higher', 'immediate']) assert.equal(writes[name]?.mod & 3, 1, name);
});

test('T1-B4 positive split products in either order match FMADD and clamps preserve updates', async () => {
  const { writes, shapes } = await scan(p => {
    const real = (name, ...ops) => p.fn(name, op.ldrs(4, 0, 48), ops, op.strs(4, 0, 48), op.ret);
    const magnitude = [op.ldrs(5, 0, 16), 0x1e20c0a5], mul = 0x1e2208a6;
    real('split', magnitude, mul, 0x1e262884);
    real('reverse', magnitude, mul, 0x1e2428c4);
    real('fused', magnitude, 0x1f0210a4);
    real('min', 0x1e202884, 0x1e215884);
    real('max', 0x1e202884, 0x1e214884);
  });
  for (const name of ['split', 'reverse', 'fused', 'min', 'max']) {
    assert.equal(writes[name]?.mod, 9, name);
    assert.equal(shapes[name]?.detail.adds, true, name);
  }
});

test('T1-B5 variable X0 addresses survive joins and register transforms as unusable edges', async () => {
  const bad = {
    scaled:0x8b020400, extended:0x8b22c000, selector:0x8b010000, swapped:0x8b000040,
    conditional:[op.cbz(3, 2), op.add(0, 0, 16)], select:0x9a820000, nested:[0x8b020400, op.add(0, 0, 16)],
    and:0x8a000040, orr:0xaa000040, xor:0xca000040, madd:0x9b030040, ubfx:0xd3410800,
    merge:0xb37e0840, movk:op.movk(0, 1, 16), mixed:[op.ldr(2, 0, 24), 0x8b000040],
    shiftedBase:[op.movz(2, 16), 0x8b000440], negative:[op.movz(2, 0xff), 0x8b228000],
    lostBits:[op.movz(2, 0x8000, 48), 0x8b020400], subtract:[op.movz(2, 16), 0xcb020000],
    overflow:[op.add(0, 0, 1), op.movz(2, 16, 16), 0x8b020000],
  };
  const fixed = {
    shifted:[op.movz(2, 8), 0x8b020400], commuted:[op.movz(2, 16), 0x8b000040],
    lsr:[op.movz(2, 32), 0x8b420400], asr:[op.movz(2, 32), 0x8b820400],
  };
  for (let option = 0; option < 8; option++) fixed['extend' + option] = [op.movz(2, 8), 0x8b220400 | option << 13];
  for (const off of [48, 64]) {
    const { index, input, rank, shapes } = await scan(p => {
      show(p, off).fn('leaf', change(0, 48), op.ret);
      for (const [name, body] of Object.entries({ ...bad, ...fixed, loaded:op.ldr(0, 0, 24) }))
        p.fn(name, body, tail('leaf')).fn('outer' + name, tail(name));
      p.fn('badCall', bad.conditional, op.bl('leaf'), op.ret)
        .fn('fixedCall', fixed.shifted, op.bl('leaf'), op.ret);
    });
    const rows = await rank('score'), edges = {}, { view, count } = index.edges;
    for (let i = 0; i < count * 16; i += 16) {
      const name = input.name(index.address(index.starts[view.getUint32(i, true)]));
      edges[name] = [view.getUint8(i + 15), view.getUint32(i + 8, true)];
    }
    for (const name of Object.keys(bad)) {
      assert.deepEqual(edges[name], [0x63, 0], name);
      for (const caller of [name, 'outer' + name]) {
        assert.equal(rows[caller], undefined, caller);
        assert.equal(shapes[caller], undefined, caller);
      }
    }
    assert.equal(edges.badCall, undefined);
    assert.deepEqual(edges.fixedCall, [0x32, 16]);
    assert.equal(!!rows.fixedCall, off === 64);
    for (const name of Object.keys(fixed)) {
      assert.deepEqual(edges[name], [0x33, 16], name);
      assert.deepEqual(edges['outer' + name], [0xb3, 0], name);
      for (const caller of [name, 'outer' + name]) assert.equal(!!rows[caller], off === 64, caller);
    }
    assert.deepEqual(edges.loaded, [0x23, 0]);
    for (const name of ['loaded', 'outerloaded']) assert.equal(!!rows[name], off === 48, name);
  }
});

test('T1-B5 a loaded base with an X0 index can identify a field but cannot forward X0', async () => {
  const { writes, index, input, rank } = await scan(p => {
    const base = op.ldr(3, 2, 16), scaled = 0x8b000868; // ADD X8,X3,X0,LSL #2
    show(p, 48).fn('leaf', change(0, 48), op.ret)
      .fn('indexed', base, scaled, change(8, 48), op.ret)
      .fn('amount', base, scaled, op.str(8, 2, 16), op.ret)
      .fn('mixedEdge', base, scaled, op.mov(0, 8), tail('leaf'))
      .fn('mixedJoin', base, scaled, op.cbz(1, 2), op.mov(8, 3), op.mov(0, 8), tail('leaf'));
  });
  assert.equal(writes.indexed?.mod & 3, 1);
  assert.equal(writes.amount?.mod & 3, 1);
  const rows = await rank('score'), flags = {}, { view, count } = index.edges;
  for (let i = 0; i < count * 16; i += 16)
    flags[input.name(index.address(index.starts[view.getUint32(i, true)]))] = view.getUint8(i + 15);
  for (const name of ['mixedEdge', 'mixedJoin']) {
    assert.equal(flags[name], 0x63, name);
    assert.equal(rows[name], undefined, name);
  }
});

test('2g-1 using X0 as the amount preserves the loaded field and update direction', async () => {
  const { writes, shapes } = await scan(p => {
    for (const wide of [true, false]) for (const sub of [false, true]) for (const src of [0, 1, 3]) {
      const alu = add(8, 8, src) | (wide ? 0x80000000 : 0) | (sub ? 0x40000000 : 0);
      p.fn([wide, sub, src].join(), (wide ? op.ldr : op.ldrw)(8, 2, 48), alu,
        (wide ? op.str : op.strw)(8, 2, 48), op.ret);
    }
    p.fn('commuted', op.ldr(8, 2, 48), 0x8b080008, op.str(8, 2, 48), op.ret);
  });
  for (const wide of [true, false]) for (const sub of [false, true]) for (const src of [0, 1, 3]) {
    const name = [wide, sub, src].join();
    assert.equal(writes[name]?.off, 48, name);
    assert.equal(writes[name].mod, sub ? 2 : 1, name);
    assert.equal(shapes[name]?.detail[sub ? 'subtracts' : 'adds'], true, name);
  }
  assert.equal(writes.commuted?.mod, 1);
});

test('2g-2 a store through a SIMD alias invalidates only exposed spills', async () => {
  const upper = [0x9eaf0149, 0x9eae012b], lower = [0x9e670149, 0x9e66012b]; // X10 → D9 lane → X11
  const { writes, shapes } = await scan(p => {
    const spill = (name, at, transfer, store = op.str(3, 11, 0)) =>
      p.fn(name, op.subSp(64), op.str(0, 31, 16), op.ldrw(9, 0, 48), add(9, 9, 2),
        op.add(10, 31, at), transfer, store, op.ldr(8, 31, 16), op.strw(9, 8, 48), op.addSp(64), op.ret);
    spill('upper', 16, upper);
    spill('lower', 16, lower);
    spill('direct', 16, op.mov(11, 10));
    spill('higher', 32, upper);
    spill('private', 16, upper, op.str(3, 31, 32));
    spill('live', 16, upper, op.nop);
  });
  for (const name of ['upper', 'lower', 'direct']) {
    assert.equal(writes[name]?.mod & 3, 0, name);
    assert.ok(!shapes[name]?.detail.adds, name);
  }
  for (const name of ['higher', 'private', 'live']) assert.equal(writes[name]?.mod, 1, name);
});

async function checkX0Paths(bad, clean = {}) {
  for (const off of [48, 64]) {
    const { index, input, rank, shapes } = await scan(p => {
      show(p, off).fn('leaf', change(0, 48), op.ret);
      for (const [name, body] of Object.entries({ ...bad, ...clean, fixed:[op.movz(2, 8), 0x8b020400] }))
        p.fn(name, body, tail('leaf')).fn('outer' + name, tail(name));
    });
    const rows = await rank('score'), edges = {}, { view, count } = index.edges;
    for (let i = 0; i < count * 16; i += 16) {
      const name = input.name(index.address(index.starts[view.getUint32(i, true)]));
      edges[name] = [view.getUint8(i + 15), view.getUint32(i + 8, true)];
    }
    assert.deepEqual(edges.fixed, [0x33, 16]);
    for (const name of ['fixed', 'outerfixed']) assert.equal(!!rows[name], off === 64, name);
    for (const name of Object.keys(bad)) {
      assert.deepEqual(edges[name], [0x63, 0], name);
      for (const caller of [name, 'outer' + name]) {
        assert.equal(rows[caller], undefined, caller);
        assert.equal(shapes[caller], undefined, caller);
      }
    }
    for (const name of Object.keys(clean)) {
      assert.deepEqual(edges[name], [0x23, 0], name);
      for (const caller of [name, 'outer' + name]) assert.equal(!!rows[caller], off === 48, caller);
    }
  }
}

test('2g-3 SIMD copies and partial writes retain X0 dependence without exact identity', async () => {
  const fixed = [op.movz(2, 8), 0x8b020400], toD = 0x9e670005, fromD = 0x9e6600a0, from6 = 0x9e6600c0;
  const dup = 0x4e080c05, copy = 0x4ea51ca6;
  await checkX0Paths({
    fixedDup:[fixed, dup, fromD], fixedCopy:[fixed, toD, copy, from6],
    dup:[0x8b020400, dup, fromD], copy:[0x8b020400, toD, copy, from6],
    high:[fixed, 0x9eaf0005, 0x9eae00a0], keepLow:[fixed, toD, 0x9eaf0045, fromD],
    insert:[fixed, 0x4e181c05, 0x4e183ca0], insertGP:[fixed, toD, 0x4e181c45, fromD],
    insertVector:[fixed, toD, 0x6e180445, fromD], extract:[fixed, toD, 0x6e050846, from6],
    orr:[fixed, toD, 0x4ea51c46, from6], lane:[fixed, toD, 0x4e1804a6, from6],
    eor3:[fixed, toD, 0xce041466, from6], bcax:[fixed, toD, 0xce241466, from6], // Va = V5
    tblWrap:[fixed, 0x9e67001f, 0x4e0743c6, from6], // V31 in the V30,V31,V0 list
    smov:[fixed, toD, 0x0e032ca0], umov:[fixed, toD, 0x0e0c3ca0], orrImm:[fixed, toD, 0x4f001425, fromD],
    tbl:[fixed, toD, 0x4e074066, from6], tbx:[fixed, toD, 0x4e071065, fromD],
    bsl:[fixed, toD, 0x6e631c45, fromD], bit:[fixed, toD, 0x6ea31c45, fromD],
    bif:[fixed, toD, 0x6ee31c45, fromD], fused:[fixed, toD, 0x1f431446, from6],
    fmla:[fixed, toD, 0x4e63cc45, fromD], signed:[fixed, 0x9e620005, 0x9e7800a0],
    unsigned:[fixed, 0x9e43f805, fromD], spill:[op.subSp(64), fixed, dup, 0xfd000be5, 0xfd400be6, op.addSp(64), from6],
  }, {
    loaded:op.ldr(0, 0, 24), zero:[toD, 0x9e6703e5, fromD], immediate:[toD, 0x4f00e405, fromD],
    overwrite:[toD, 0x9e670045, fromD], laneNumber:[0x9e670008, 0x4e080c45, fromD],
    moveVector:[toD, 0x4ea21c45, fromD], eorVector:[toD, 0x6e231c45, fromD],
  });
});

test('2g-4 joining an X0 path with SP or spilling an unknown still blocks forwarding', async () => {
  const scaled = 0x8b020400, stack = op.add(4, 31, 16), choose = 0x9a840000;
  await checkX0Paths({
    join:[scaled, op.cbz(3, 2), op.add(0, 31, 16)], select:[scaled, stack, choose],
    reverse:[scaled, stack, 0x9a800080], plainJoin:[op.cbz(3, 2), op.add(0, 31, 16)],
    plainSelect:[stack, choose], amount:[op.ldr(8, 2, 48), 0x8b000108, op.mov(0, 8)],
    unknown:[op.subSp(64), op.movk(0, 1, 16), op.str(0, 31, 16), op.ldr(0, 31, 16), op.addSp(64)],
    spillJoin:[op.subSp(64), op.str(0, 31, 16), op.cbz(3, 2), op.str(2, 31, 16), op.ldr(0, 31, 16), op.addSp(64)],
    spillOneArm:[op.subSp(64), op.cbz(3, 2), op.str(0, 31, 16), op.ldr(0, 31, 16), op.addSp(64)],
    spillPending:[op.subSp(64), op.str(0, 31, 16), op.cbz(3, 2), op.str(9, 31, 16), op.ldr(0, 31, 16), op.addSp(64)],
    accumulator:0x9b030040, merge:0xb37e0840, xor:0xca000040,
  }, {
    bitfieldImmediate:0xd3400c40, moveWide:op.movz(0, 0), addImmediate:op.add(0, 2, 16),
    zeroRegister:op.mov(0, 31), movkImmediate:[op.mov(0, 2), op.movk(0, 0)],
  });
});

test('2g-4 loop entry retains incoming X0 dependence and calls produce fresh objects', async () => {
  const loop = [op.nop, 0xb5ffffe3]; // CBNZ X3 back to NOP
  const { index, input } = await scan(p => {
    p.fn('leaf', change(0, 48), op.ret).fn('make', op.ret)
      .fn('live', 0x8b020400, loop, tail('leaf'))
      .fn('saved', 0x8b020400, op.mov(19, 0), loop, op.mov(0, 19), tail('leaf'))
      .fn('savedVector', 0x8b020400, 0x4e080c05, 0x4ea51ca9, loop, 0x9e660120, tail('leaf'))
      .fn('result', op.bl('make'), tail('leaf'));
  });
  const flags = {}, { view, count } = index.edges;
  for (let i = 0; i < count * 16; i += 16)
    flags[input.name(index.address(index.starts[view.getUint32(i, true)]))] = view.getUint8(i + 15);
  // Volatile X1 is also cleared at the loop header or call.
  assert.deepEqual(flags, { live:0x43, saved:0x43, savedVector:0x43, result:0x05 });
});

const upperSP = at => [op.add(9, 31, at), 0x9eaf0125, 0x9eae00aa]; // X9 → V5.D[1] → X10
const spillUpdate = (p, name, at, store) =>
  p.fn(name, op.subSp(64), op.str(0, 31, 16), op.ldrw(12, 0, 48), add(12, 12, 2),
    upperSP(at), store, op.ldr(8, 31, 16), op.strw(12, 8, 48), op.addSp(64), op.ret);

test('2i-1 REG-MEMBER-UPPER-SP-DISJOINT a disjoint store preserves the update and displacement', async () => {
  const { writes, shapes, index } = await scan(p => {
    spillUpdate(p, 'update', 16, op.str(3, 10, 16));
    p.fn('leaf', change(0, 48), op.ret)
      .fn('forward', op.subSp(32), op.add(0, 0, 16), op.str(0, 31, 0), upperSP(0),
        op.str(3, 10, 16), op.ldr(0, 31, 0), op.addSp(32), tail('leaf'));
  });
  assert.equal(writes.update?.mod, 1);
  assert.equal(shapes.update?.detail.adds, true);
  assert.equal(index.edges.count, 1);
  assert.deepEqual([index.edges.view.getUint8(15), index.edges.view.getUint32(8, true)], [0x33, 16]);
});

test('2i-2 REG-MEMBER-UPPER-SP-OVERLAP both SP+32 minus 16 stores replace the saved base', async () => {
  const { writes, shapes } = await scan(p => {
    spillUpdate(p, 'stur', 32, 0xf81f0143); // STUR X3,[X10,#-16]
    spillUpdate(p, 'sub', 32, [0xd100414a, op.str(3, 10, 0)]); // SUB X10,X10,#16
    spillUpdate(p, 'intact', 32, op.str(3, 10, 0));
  });
  assert.equal(writes.intact?.mod, 1);
  for (const name of ['stur', 'sub']) {
    assert.equal(writes[name]?.mod & 3, 0, name);
    assert.ok(!shapes[name]?.detail.adds, name);
  }
});

async function checkDisplacedX0(paths, overwritten = {}) {
  const { index, input, rank } = await scan(p => {
    show(p, 48).fn('leaf', change(0, 48), op.ret);
    for (const [name, body] of Object.entries({ ...paths, ...overwritten }))
      p.fn(name, op.add(0, 0, 16), body, tail('leaf'));
  });
  const rows = await rank('score'), edges = {}, { view, count } = index.edges;
  for (let i = 0; i < count * 16; i += 16) {
    const name = input.name(index.address(index.starts[view.getUint32(i, true)]));
    edges[name] = [view.getUint8(i + 15), view.getUint32(i + 8, true)];
  }
  for (const name of Object.keys(overwritten)) assert.deepEqual(edges[name], [0x23, 0], name);
  for (const name of Object.keys(paths)) {
    // The leaf writes at incoming X0+64. A blocked edge is safe, a match at +48 is false.
    assert.deepEqual(edges[name], edges[name]?.[0] === 0x63 ? [0x63, 0] : [0x33, 16], name);
    assert.equal(rows[name], undefined, name);
  }
}

test('2i-3 REG-MEMBER-NARROW-HIGH narrowing into the upper half preserves the low X0 lane', async () => {
  const paths = {}, overwritten = {};
  const narrow = { xtn:0x4ea128c5, fcvtn:0x4e6168c5, shrn:0x4f3d84c5, addhn:0x4ea740c5 };
  for (const [name, word] of Object.entries(narrow)) {
    paths[name + '2'] = [0x9e670005, word, 0x9e6600a0]; // FMOV D5,X0 ... FMOV X0,D5
    overwritten[name] = [0x9e670005, word & ~0x40000000, 0x9e6600a0]; // Q=0 replaces D5
  }
  await checkDisplacedX0(paths, overwritten);
});

test('2i-4 REG-MEMBER-Q-SPILL an X reload from either half of a Q spill retains X0 dependence', async () => {
  const spill = (move, off, ...stores) => [op.subSp(32), move, 0x3d8003e5, ...stores, op.ldr(0, 31, off), op.addSp(32)];
  await checkDisplacedX0({ low:spill(0x9e670005, 0), high:spill(0x9eaf0005, 8) }); // STR Q5,[SP]
  const low = op.str(3, 31, 0), high = op.str(3, 31, 8);
  await checkDisplacedX0({
    lowPreserved:spill(0x9e670005, 0, high), highPreserved:spill(0x9eaf0005, 8, low),
    lowPartial:spill(0x9e670005, 0, op.strw(3, 31, 4)),
    highPartial:spill(0x9eaf0005, 8, op.strw(3, 31, 8)),
  }, {
    lowReplaced:spill(0x9e670005, 0, low), highReplaced:spill(0x9eaf0005, 8, high),
    bothReplaced:spill(0x9e670005, 0, low, high),
  });
});
