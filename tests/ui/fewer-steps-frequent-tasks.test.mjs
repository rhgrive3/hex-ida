// Fewer steps for frequent tasks (UI light package P4):
// - selecting a listing row no longer opens 「この 1 行の意味」; a second
//   click/tap on the selected row, Enter, or the row menu does;
// - double-click follows the row's branch/call target instead of opening the
//   inline patch editor;
// - opening a file lands on main → entry → first function;
// - the omnibox makes a clear single function hit the Enter default, and sends
//   byte patterns / instruction text to the code search instead of a dead end;
// - Japanese words find everyday `>` commands;
// - function tab switches replace history and Esc no longer goes Back;
// - rename inputs start from the current name.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import test from 'node:test';
import { CodeViewer } from '../../js/viewer.js';
import { App } from '../../js/app.js';
import { buildOmniboxCandidates, buildOmniboxCandidatesSync, dispatchOmniboxItem } from '../../js/ui/omnibox-dispatch.js';
import { asmQueryShape, looksLikeHexBytes } from '../../js/ui/query-shape.js';
import { pickLandingFunction } from '../../js/ui/product-base.js';
import { unifiedCodeSearchKind } from '../../js/ui/panels/search.js';

const read = (rel) => fs.readFileSync(new URL('../../' + rel, import.meta.url), 'utf8');

function appWithRow() {
  const state = {};
  const app = Object.assign(Object.create(App.prototype), {
    store: { get: (k) => state[k], set: (patch) => Object.assign(state, patch) },
    prefs: { rowDetailHintSeen: true },
    viewer: { lastPointerType: 'mouse' },
  });
  return { app, state };
}

test('selecting a row only selects it; the detail opens on reselect (mouse waits out a double-click)', (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const { app, state } = appWithRow();
  app.onSelectRow(7);
  assert.equal(state.selectedRow, 7);
  assert.equal(app._detailTimer, 0, 'a plain selection must not schedule the detail sheet');
  app.openRowDetail(7);
  assert.notEqual(app._detailTimer, 0, 'a second click on the selected row schedules the detail');
  // A double-click that follows a branch cancels the pending detail.
  app.onSelectRow(7);
  assert.equal(app._detailTimer, 0);
});

test('viewer: reselecting the selected row asks for its detail; double-click follows a target, not the patch editor', () => {
  const src = read('js/viewer.js');
  assert.match(src, /const again = sameRow\(this\.selectedRow, row\);\s*this\.select\(row, true\);\s*if \(again && typeof this\.onReselect === 'function'\) \{[\s\S]{0,300}swallowTrailingClick = true;\s*this\.onReselect\(row\);/);
  const dbl = src.slice(src.indexOf("addEventListener('dblclick'"), src.indexOf("addEventListener('contextmenu'"));
  assert.match(dbl, /\.tok-target\[data-target-addr\]/);
  assert.match(dbl, /this\.onJumpTarget\(target, row\)/);
  assert.doesNotMatch(dbl, /onEditRow/);
  const appSrc = read('js/app.js');
  assert.doesNotMatch(appSrc, /inlinePatchRow/, 'double-click must not open the inline patch editor');
  assert.match(appSrc, /onReselect: \(row\) => this\.openRowDetail\(row\)/);
  assert.match(appSrc, /case 'Enter': \{[\s\S]{0,300}showDetail\(this, sel\)/);
});

test('#10108: a double-click follows the clicked operand, and never guesses between targets', () => {
  const a = { dataset: { targetAddr: '0x30' } };
  const b = { dataset: { targetAddr: '0x80' } };
  function follow(clicked, targets) {
    const row = { _row: 7, querySelector: () => targets[0], querySelectorAll: () => targets };
    const target = { closest: (selector) => selector === '.row' ? row : selector.startsWith('.tok-target') ? clicked : null };
    const jumps = [];
    const viewer = Object.assign(Object.create(CodeViewer.prototype), {
      mode: 'asm', totalRows: 12, vp: { addEventListener(type, listener) { this[type] = listener; } },
      onJumpTarget: (addr, index) => jumps.push([addr, index]), select() {},
    });
    viewer._bindPointer();
    viewer.vp.dblclick({ target, preventDefault() {} });
    return jumps;
  }
  assert.deepEqual(follow(b, [a, b]), [[0x80n, 7]]);
  assert.deepEqual(follow(null, [a, b]), []);
  assert.deepEqual(follow(null, [a]), [[0x30n, 7]]);
  assert.deepEqual(follow(null, []), []);
});

test('landing target: main, then the entry point, then _start, then the first function', () => {
  const regions = [{ id: 'text', exec: true, vmAddr: 0x1000n, size: 0x1000n }, { id: 'data', exec: false, vmAddr: 0x3000n, size: 0x100n }];
  const make = (names, addrs, funcs, entry = null) => ({
    store: { get: (k) => (k === 'regions' ? regions : null) },
    currentSlice: () => ({ info: { entry } }),
    symbols: {
      names, addrs, funcs: BigInt64Array.from(funcs),
      functionAt: (a) => (funcs.includes(a) ? { start: a } : null),
    },
  });
  assert.equal(pickLandingFunction(make(['helper', 'main', '_start'], [0x1000n, 0x1200n, 0x1400n], [0x1000n, 0x1200n, 0x1400n], 0x1400n)), 0x1200n);
  assert.equal(pickLandingFunction(make(['helper', '_start'], [0x1000n, 0x1400n], [0x1000n, 0x1300n, 0x1400n], 0x1300n)), 0x1300n);
  assert.equal(pickLandingFunction(make(['helper', '_start'], [0x1000n, 0x1400n], [0x1000n, 0x1400n])), 0x1400n);
  assert.equal(pickLandingFunction(make([], [], [0x1100n, 0x1400n])), 0x1100n);
  // A "main" that is data, not code, is skipped.
  assert.equal(pickLandingFunction(make(['main', 'f'], [0x3000n, 0x1100n], [0x1100n])), 0x1100n);
  // The sample prefers _main.
  assert.equal(pickLandingFunction(make(['_main', 'main'], [0x1200n, 0x1000n], [0x1000n, 0x1200n]), { sample: true }), 0x1200n);
});

test('file open lands on the picked function, refreshes the address bar on symbols, and opens the sample in pseudo-C', () => {
  const src = read('js/ui/product-base.js');
  assert.match(src, /const target = pickLandingFunction\(app, \{ sample: pending\.sample \}\);/);
  assert.match(src, /'symbolsGen' in patch \|\| 'symbolsReady' in patch\)\) return;\s*scheduleUpdate\(\);/);
  assert.match(src, /router\.navigate\('\/function\/' \+ target\.toString\(\) \+ '\/pseudocode', \{ replace: true \}\);/);
  const appSrc = read('js/app.js');
  assert.doesNotMatch(appSrc, /showSampleGuide\(this\)/, 'the sample no longer stacks the guide sheet');
  const guide = read('js/panels-base.js');
  assert.match(guide, /openFunctionSurface\(app, addr, 'pseudocode'\)/);
  // The sample hint's "Functions" action reports a failed lazy import instead of swallowing it.
  assert.doesNotMatch(src, /m\.showSampleGuide\(app\)\)\.catch\(\(\) => \{\}\)/);
  assert.match(src, /m\.showSampleGuide\(app\)\)\.catch\(\(\) => \{\s*recordFallback\('product-base:sample-guide-import'\);\s*toast\(/);
});

const fileApp = { store: { get: (k) => (k === 'fileInfo' ? { name: 'a.elf' } : null) } };
const fnDeps = (fns) => ({
  ja: () => true,
  matchingFunctionItems: async (_app, q) => fns.filter((f) => f.name.toLowerCase().includes(q.toLowerCase())),
  queryStrings: async () => [],
});

test('omnibox: a partial name with one function hit makes that function the Enter default', async () => {
  const res = await buildOmniboxCandidates(fileApp, '_sta', fnDeps([{ name: '_start', addr: 0x1400n }, { name: 'main', addr: 0x1200n }]));
  assert.equal(res.items[0].kind, 'function');
  assert.equal(res.items[0].addr, 0x1400n);
  assert.equal(res.items[1].kind, 'search-all');
  assert.equal(res.autoSelectFirst, true);
});

test('omnibox: a clearly best prefix hit wins; equally good hits keep "search all" first', async () => {
  const clear = await buildOmniboxCandidates(fileApp, 'sum', fnDeps([{ name: 'sum_until_neg', addr: 0x10n }, { name: 'checksum', addr: 0x20n }]));
  assert.equal(clear.items[0].kind, 'function');
  assert.equal(clear.items[0].title, 'sum_until_neg');
  const tie = await buildOmniboxCandidates(fileApp, 'zq', fnDeps([{ name: 'zq_a', addr: 0x10n }, { name: 'zq_b', addr: 0x20n }]));
  assert.equal(tie.items[0].kind, 'search-all');
});

test('omnibox: byte patterns and instruction text go to the code search', async () => {
  const hex = await buildOmniboxCandidates(fileApp, 'C0 03 5F D6', fnDeps([]));
  assert.equal(hex.items[0].kind, 'search-code');
  assert.equal(hex.items[0].mode, 'hex');
  const strong = await buildOmniboxCandidates(fileApp, 'mov x0, x1', fnDeps([]));
  assert.equal(strong.items[0].kind, 'search-code');
  assert.equal(strong.items[0].mode, 'asm');
  const bare = await buildOmniboxCandidates(fileApp, 'ret', fnDeps([]));
  assert.equal(bare.items[0].kind, 'search-code');
  assert.equal(bare.items[1].kind, 'search-all');
  // A bare mnemonic that also names functions keeps the names first and still offers the code search.
  const named = await buildOmniboxCandidates(fileApp, 'add', fnDeps([{ name: 'add_item', addr: 0x10n }, { name: 'address_of', addr: 0x20n }]));
  assert.notEqual(named.items[0].kind, 'search-code');
  assert.ok(named.items.some((it) => it.kind === 'search-code'));
  const calls = [];
  assert.equal(dispatchOmniboxItem(hex.items[0], { app: fileApp, openCodeSearch: (...a) => calls.push(a) }), true);
  assert.deepEqual(calls, [[fileApp, 'hex', 'C0 03 5F D6']]);
});

test('query shapes', () => {
  assert.equal(looksLikeHexBytes('C0 03 5F D6'), true);
  assert.equal(looksLikeHexBytes('c0 03 ?? d6'), true);
  assert.equal(looksLikeHexBytes('dead'), false);
  assert.equal(asmQueryShape('ret'), 'weak');
  assert.equal(asmQueryShape('bl 0x1234'), 'strong');
  assert.equal(unifiedCodeSearchKind('bl _objc_msgSend'), 'asm-strong');
  assert.equal(unifiedCodeSearchKind('b Foo::render'), 'asm-strong');
  assert.equal(unifiedCodeSearchKind('bl -[Panel setTitle:]'), 'asm-strong');
  assert.equal(unifiedCodeSearchKind('objc_msgSend'), null, 'keep plain names in All');
  assert.equal(asmQueryShape('ldr w8, [x0, #0x20]'), 'strong');
  assert.equal(asmQueryShape('b.eq 0x10'), 'strong');
  assert.equal(asmQueryShape('BC.EQ 0x10'), 'strong');
  assert.equal(asmQueryShape('bc'), null);
  assert.equal(asmQueryShape('bc.zz'), null);
  assert.equal(asmQueryShape('b.zz'), null);
  assert.equal(asmQueryShape('my_puts'), null);
  assert.equal(asmQueryShape('攻撃'), null);
  assert.equal(unifiedCodeSearchKind('C0 03 5F D6'), 'hex');
  assert.equal(unifiedCodeSearchKind('ret'), 'asm-weak');
  assert.equal(unifiedCodeSearchKind('HP'), null);
});

test('search sheet: 「すべて」 runs byte and instruction searches; バイト検索 opens on 16進バイト', () => {
  const src = read('js/ui/panels/search.js');
  // Submitting from All must carry the typed query into the selected tab.
  assert.match(src, /if \(codeKind === 'hex' \|\| codeKind === 'asm-strong'\) \{ setKind\(codeKind === 'hex' \? 'hex' : 'asm', \{carryInput:true\}\); return run\(\); \}/);
  assert.match(src, /export function showSearch\(app, opts = \{\}\)/);
  const pb = read('js/ui/product-base.js');
  assert.match(pb, /showSearchPanel\(app, \{ kind: 'hex' \}\)/);
  assert.match(pb, /openCodeSearch: \(a, kind, query\) => requireFile\(a, \(\) => showSearchPanel\(a, \{ kind, query, autorun: true \}\)\)/);
});

test('`>` commands are found by Japanese words', () => {
  const ids = (q) => buildOmniboxCandidatesSync(fileApp, q, { ja: () => true }).items.map((it) => it.command);
  assert.ok(ids('>ブックマーク').includes('bookmarks'));
  assert.ok(ids('>名前').includes('rename'));
  assert.ok(ids('>文字列').includes('strings'));
  assert.ok(ids('>サンプル').includes('sample'));
  assert.ok(ids('>ファイル').includes('open'));
  assert.ok(ids('>参照元').includes('xrefs'));
  assert.ok(ids('>お気に入り').includes('bookmarks'));
});

test('empty omnibox 検索 focuses the box; Esc no longer goes Back; tab switches replace history', () => {
  const pb = read('js/ui/product-base.js');
  assert.match(pb, /if \(!rawTrimmed\) \{ hideResults\(\); input\.focus\(\); return; \}/);
  const esc = pb.slice(pb.indexOf("if (event.key === 'Escape' && !hasOverlay && !event.metaKey"), pb.indexOf("if (hasOverlay || event.metaKey || event.ctrlKey || event.altKey) return;"));
  assert.doesNotMatch(esc, /goBack\(\)/);
  // Every function tab bar replaces the history entry between function tabs
  // (the アセンブリ tab leaves the function screen, so Back returns to it).
  const tabBars = (src) => [...src.matchAll(/tabs\(FUNCTION_TABS,[\s\S]*?\{ panelId/g)].map((m) => m[0]);
  const REPLACES = /\{ replace: (?:true|next !== 'assembly') \}\)/;
  const tabCalls = tabBars(pb);
  assert.ok(tabCalls.length >= 2);
  for (const call of tabCalls) assert.match(call, REPLACES);
  for (const rel of ['js/ui/product-hardened.js', 'js/ui/product-evidence-hardened.js']) {
    const calls = tabBars(read(rel));
    assert.ok(calls.length >= 1, rel);
    for (const call of calls) assert.match(call, REPLACES, rel);
  }
});

test('rename inputs start from the current name; an unchanged default is not saved as a custom name', () => {
  const tb = read('js/tools-base.js');
  assert.match(tb, /const shownName = initialName \|\| \(cur \? readableName\(cur\) : ''\);\s*const nameIn = input\([^\n]*, shownName\);/);
  assert.match(tb, /const keptOriginal = !initialName && v === shownName && v !== '';\s*if \(keptOriginal\) v = '';/);
  const pb = read('js/ui/product-base.js');
  assert.match(pb, /const shownName = initialCustom \|\| String\(displayName \|\| ''\)\.trim\(\) \|\| varKey;\s*nameIn\.value = shownName;/);
  assert.match(pb, /if \(!initialCustom && nextName === shownName\) \{\s*sheet\.close\(\);\s*return;\s*\}/);
});
