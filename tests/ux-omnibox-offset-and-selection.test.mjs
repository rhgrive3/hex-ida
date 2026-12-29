import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { classifyOmnibox, intentLabel } from '../js/ai/interaction/omnibox.js';
import { buildOmniboxCandidates, buildOmniboxCandidatesSync, dispatchOmniboxItem, decimalSearchIsDefault } from '../js/ui/omnibox-dispatch.js';

test('omnibox classifies file offsets (fo:/file:) and invalid hex/offset inputs', () => {
  assert.equal(classifyOmnibox('fo:0x440').kind, 'file-offset');
  assert.equal(classifyOmnibox('fo:0x440').value, '0x440');
  assert.equal(classifyOmnibox('file:0x100').kind, 'file-offset');
  assert.equal(classifyOmnibox('fo:128').kind, 'file-offset');

  assert.equal(classifyOmnibox('0xZZZZ').kind, 'invalid-address');
  assert.equal(classifyOmnibox('fo:0xZZZZ').kind, 'invalid-address');
  assert.equal(classifyOmnibox('fo:').kind, 'invalid-address');

  assert.ok(intentLabel('file-offset', true));
  assert.ok(intentLabel('invalid-address', false));
});

test('omnibox-dispatch resolves fo:0x440 via image.offsetToAddress and region fallback, and notifies on invalid/out-of-range/unmapped', () => {
  const navigated = [];
  const toasts = [];
  const jumped = [];
  const router = { navigate: (p) => navigated.push(p) };
  const app = {
    store: {
      get: (k) => {
        if (k === 'fileInfo') return { size: 0x2000 };
        if (k === 'regions') return [{ id: 'text', fileOffset: 0x400n, vmAddr: 0x100000400n, size: 0x400n }];
        return null;
      },
    },
    image: {
      offsetToAddress: (off) => (off >= 0x400n && off < 0x800n ? 0x100000000n + off : null),
    },
    goToAddress: (addr) => { jumped.push(addr); return true; },
  };
  const ctx = { app, router, ja: () => false, toast: (m) => toasts.push(m) };

  // 1. Valid mapped file offset fo:0x440 -> VA 0x100000440
  const foRes = buildOmniboxCandidatesSync(app, 'fo:0x440', { ja: () => false });
  assert.equal(foRes.syncHandled, true);
  assert.equal(foRes.items[0].kind, 'file-offset');
  assert.equal(foRes.items[0].addr, 0x100000440n);
  dispatchOmniboxItem(foRes.items[0], ctx);
  assert.equal(jumped.at(-1), 0x100000440n);
  assert.equal(navigated.at(-1), '/code/4294968384');

  // 2. Fallback via regions when image.offsetToAddress is absent
  const appNoImage = { ...app, image: null };
  const foFallback = buildOmniboxCandidatesSync(appNoImage, 'file:0x450', { ja: () => false });
  assert.equal(foFallback.items[0].kind, 'file-offset');
  assert.equal(foFallback.items[0].addr, 0x100000450n);

  // 3. Out-of-range file offset
  const oobRes = buildOmniboxCandidatesSync(app, 'fo:0x99999', { ja: () => false });
  assert.equal(oobRes.items[0].kind, 'address-error');
  dispatchOmniboxItem(oobRes.items[0], ctx);
  assert.match(toasts.at(-1), /out of range/i);

  // 4. Unmapped file offset
  const unmappedRes = buildOmniboxCandidatesSync(app, 'fo:0x10', { ja: () => false });
  assert.equal(unmappedRes.items[0].kind, 'address-error');
  dispatchOmniboxItem(unmappedRes.items[0], ctx);
  assert.match(toasts.at(-1), /No virtual address/i);

  // 5. Invalid hex input 0xZZZZ
  const badHexRes = buildOmniboxCandidatesSync(app, '0xZZZZ', { ja: () => false });
  assert.equal(badHexRes.syncHandled, true);
  assert.equal(badHexRes.items[0].kind, 'address-error');
  dispatchOmniboxItem(badHexRes.items[0], ctx);
  assert.match(toasts.at(-1), /Invalid address/i);
  assert.equal(navigated.length, 1, 'invalid input must not navigate to Explorer search');
});

test('viewer handles shiftKey in pointerup and click to extend multi-row selection', () => {
  const viewerSrc = fs.readFileSync('js/viewer.js', 'utf8');
  assert.match(viewerSrc, /const activate = \(row, shiftKey = false\) => \{\s*if \(shiftKey \|\| this\.rangeMode\) this\.extendTo\(row\);/);
  assert.match(viewerSrc, /if \(shift\) \{\s*lastShiftPointerUp = Date\.now\(\);\s*activate\(row, true\);/);
  assert.match(viewerSrc, /if \(e\.shiftKey\) \{\s*if \(Date\.now\(\) - lastShiftPointerUp >= 80\)/);
});


test('#9993: navigation refuses invalid saved/recent addresses without jumping', () => {
  const paths = [], opened = [];
  const ctx = { router:{navigate:p => paths.push(p)}, openAddressTarget:(_a,_r,addr) => opened.push(addr) };
  for (const addr of [-1n, -1, '-1', '0b100', '0o10', '+12', '', 2 ** 53, false]) {
    assert.equal(dispatchOmniboxItem({kind:'recent',addr},ctx),false);
    assert.equal(dispatchOmniboxItem({kind:'saved',addr},ctx),false);
  }
  assert.deepEqual(paths,[]);
  assert.deepEqual(opened,[]);
  for (const addr of [0n, '0X10', '9007199254740993', 42]) {
    assert.equal(dispatchOmniboxItem({kind:'recent',addr},ctx),true);
    assert.equal(dispatchOmniboxItem({kind:'saved',addr},ctx),true);
  }
  assert.deepEqual(paths,['/code/0','/code/16','/code/9007199254740993','/code/42']);
  assert.deepEqual(opened,[0n,16n,9007199254740993n,42n]);
});

test('#9993: focused, typed and filtered IDs use the same validated bigint for display and selection', async () => {
  const labels = [];
  const deps = {
    bookmarkLabel: (_, addr) => { labels.push(addr); return 'id-' + addr.toString(16); },
    bookmarkListOf: () => [
      { addr: '' }, { addr: false }, { addr: 1.5 }, { addr: '0x0' },
      { addr: '9007199254740993', tags: ['sheet'] }, { addr: '0X002A', note: 'Sheet' },
    ],
    recentNavEntries: () => [42, 0n, 11n],
  };
  const focus = buildOmniboxCandidatesSync(null, '', deps).items;
  assert.deepEqual([...new Set(labels)], [0n, 9007199254740993n, 42n, 11n]);
  assert.deepEqual(focus.map(row => [row.kind, row.addr, row.title]), [
    ['saved', 0n, 'id-0'], ['saved', 9007199254740993n, 'id-20000000000001'],
    ['saved', 42n, 'id-2a'], ['recent', 11n, 'id-b'],
  ]);
  const picked = [];
  const ctx = { openAddressTarget: (_app, _router, addr) => picked.push(addr) };
  const result = await buildOmniboxCandidates(null, 'sHeEt', deps);
  for (const item of result.items.filter(row => row.kind === 'saved')) {
    assert.equal(item.title, 'id-' + item.addr.toString(16));
    assert.equal(dispatchOmniboxItem(item, ctx), true);
  }
  assert.deepEqual(picked, [9007199254740993n, 42n]);
  for (const value of [42n, 42, ' 0X002A ', '42']) {
    const { items } = await buildOmniboxCandidates(null, 'label', { ...deps, parseAddressInput: () => value });
    assert.deepEqual(items.map(row => [row.kind, row.addr, row.title]), [['address', 42n, 'id-2a']]);
  }
  assert.ok(labels.every(value => typeof value === 'bigint'));
});

test('#9993: stale typed suggestions fall back to real matches before formatting', async () => {
  for (const value of [' ', 'unfinished', true, -1n, 1.5, 2 ** 53, [1]]) {
    const { items } = await buildOmniboxCandidates(null, 'sheet', {
      parseAddressInput: () => value,
      bookmarkListOf: () => [{ addr: '16', name: 'Sheet' }],
    });
    assert.deepEqual(items.map(row => row.kind), ['search-all', 'saved']);
    assert.equal(items[1].addr, 16n);
  }
});

test('#9993: omnibox routes need a destination; direct jumps and inline actions can work without a router', () => {
  const query = 'A/B & 日本語';
  const q = encodeURIComponent(query);
  const paths = [];
  const router = { navigate: path => paths.push(path) };
  for (const [item, path] of [
    [{ kind: 'ai-ask', query }, '/investigate?q=' + q],
    [{ kind: 'search-strings', query }, '/explorer/strings?q=' + q],
    [{ kind: 'search-all', query, preferScope: 'external' }, '/explorer/external?q=' + q],
    [{ kind: 'no-results-next', query }, '/investigate?q=' + q],
    [{ kind: 'external', title: query, addr: null }, '/explorer/external?q=' + q],
    [{ kind: 'recent', addr: '9007199254740993' }, '/code/9007199254740993'],
  ]) {
    for (const missing of [undefined, {}, { navigate: true }]) {
      assert.equal(dispatchOmniboxItem(item, { router: missing }), false);
    }
    assert.equal(dispatchOmniboxItem(item, { router }), true);
    assert.deepEqual(paths.splice(0), [path]);
  }
  const inline = [];
  assert.equal(dispatchOmniboxItem({ kind: 'ai-ask', query }, { getAssistant: () => ({ ask: v => inline.push(v) }) }), true);
  assert.equal(dispatchOmniboxItem({ kind: 'no-results-next', query }, { showNoResultsNextActions: v => inline.push(v) }), true);
  assert.deepEqual(inline, [query, query]);
  for (const kind of ['address', 'function', 'external']) {
    const item = { kind, addr: '0X10' };
    assert.equal(dispatchOmniboxItem(item, { toCode: true, router, app: { goToAddress: () => false } }), false);
    assert.deepEqual(paths, []);
    const app = { goToAddress: (addr, opts) => addr === 16n && opts.announce };
    assert.equal(dispatchOmniboxItem(item, { toCode: true, app }), true);
    assert.equal(dispatchOmniboxItem(item, { toCode: true, app, router }), true);
    assert.deepEqual(paths.splice(0), ['/code/16']);
  }
});

test('#9993: a missing app or an incomplete router cannot throw on direct navigation', () => {
  const paths = [];
  for (const kind of ['address', 'function', 'external']) {
    const item = { kind, addr: '0X10' };
    const router = { navigate: path => paths.push(path) };
    assert.equal(dispatchOmniboxItem(item, { toCode: true, router }), false);
    assert.equal(dispatchOmniboxItem(item, { toCode: true, app: { goToAddress: true }, router }), false);
    assert.deepEqual(paths, []);
    const app = { goToAddress: addr => addr === 16n };
    assert.equal(dispatchOmniboxItem(item, { toCode: true, app, router: { navigate: true } }), true);
  }
});

test('unmapped decimal omnibox input opens true number search; mapped and explicit addresses stay jumps', async () => {
  const target = 0x123456n;
  const section = { vmAddr:target, size:0x10n, declaredSize:0x30n, mapped:true };
  const app = { store:new Map([['fileInfo', {}], ['regions', [section]]]) };
  const noFile = { store:new Map() };
  const parseAddressInput = (_app, raw) => /^(?:0x)?[0-9]{6,16}$/i.test(raw)
    ? BigInt(raw.startsWith('0x') ? raw : '0x' + raw) : null;
  const deps = { parseAddressInput, ja:() => false };
  const seen = [];
  for (const query of ['9999999', '12346A', '12', '18446744073709551615']) {
    const { items } = await buildOmniboxCandidates(app, query, deps);
    if (query === '12346A') { assert.notEqual(items[0]?.mode, 'num'); continue; }
    assert.equal(decimalSearchIsDefault(app, query, parseAddressInput), true);
    assert.equal(items[0].mode, 'num');
    assert.match(items[0].title, /decimal number/);
    assert.equal(dispatchOmniboxItem(items[0], { app, openCodeSearch: (_app, mode, value) => seen.push([mode, value]) }), true);
  }
  assert.deepEqual(seen, [['num','9999999'], ['num','12'], ['num','18446744073709551615']]);
  assert.equal(decimalSearchIsDefault(noFile, '9999999', parseAddressInput), false);
  assert.equal(decimalSearchIsDefault(app, '18446744073709551616', parseAddressInput), false);
  const matched = (await buildOmniboxCandidates(app, '123456', deps)).items;
  assert.equal(matched[0].kind, 'address');
  assert.equal(matched[0].addr, target);
  assert.equal(matched[1].mode, 'num');
  assert.equal(decimalSearchIsDefault(app, '123456', parseAddressInput), false);
  assert.equal((await buildOmniboxCandidates(app, '123466', deps)).items[0].mode, 'num', 'zero-fill tail is not navigable');
  const explicit = (await buildOmniboxCandidates(app, '0x9999999', deps)).items;
  assert.equal(explicit[0].kind, 'address');
  assert.ok(explicit.every(row => row.mode !== 'num'));
});

test('failed address jumps display one error, owned by the application', () => {
  const errors = [];
  const ctx = {app:{goToAddress(){errors.push('unmapped dialog');return false;}},toast:m=>errors.push(m),ja:()=>false};
  assert.equal(dispatchOmniboxItem({kind:'address', addr:0x999n},ctx),false);
  assert.deepEqual(errors,['unmapped dialog']);
});

test('explicit decimal address syntax is shared by the Jump sheet and omnibox', async () => {
  const {parseAddressExpr} = await import('../js/format.js');
  for (const text of ['#1234', '1234d']) {
    assert.equal(classifyOmnibox(text).kind, 'address');
    assert.equal(parseAddressExpr(text),1234n);
    const res = await buildOmniboxCandidates({},text,{ja:()=>false,parseAddressInput:(_app,s)=>parseAddressExpr(s)});
    assert.equal(res.items[0].kind,'address');
    assert.equal(res.items[0].addr,1234n);
  }
  assert.equal(parseAddressExpr('1234'),0x1234n);
});

test('misalignment warning uses the destination architecture and never guesses a variable-width or hex position', async () => {
  const {instructionStartForMisalignedJump:check}=await import('../js/ui/product-base.js');
  const region={id:'b',exec:true,vmAddr:256n,size:128n,capability:{fixedInstructionSize:4}};
  const app={store:new Map([['currentRegion',{id:'a'}]])};
  assert.equal(check(app,region,259n,'asm'),256n);
  assert.equal(check(app,region,260n,'asm'),null);
  assert.equal(check(app,region,259n,'hex'),null);
  assert.equal(check(app,{...region,capability:{fixedInstructionSize:null}},259n,'asm'),null);
  assert.equal(check(app,{...region,exec:false},259n,'asm'),null);
});
