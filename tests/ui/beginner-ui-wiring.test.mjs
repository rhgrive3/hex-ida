// Beginner UI wiring checks found by using the browser UI end to end:
// - the omnibox lists matching strings (it used to read a cache that never existed);
// - the call graph keeps a caller whose function start is unknown;
// - the entry-path finder recognises such a caller by its call-site name.
import assert from 'node:assert/strict';
import test from 'node:test';
import { buildOmniboxCandidates } from '../../js/ui/omnibox-dispatch.js';
import { callGraph } from '../../js/graphview-base.js';
import { findEntryPaths } from '../../js/analysis/entry-paths.js';

test('omnibox shows matching strings as rows and skips unloaded sections', async () => {
  const app = { store: { get: (k) => (k === 'fileInfo' ? { name: 'a.elf' } : null) } };
  const rows = [
    { addr: 0x200179n, text: 'nine', region: { read: true } },
    { addr: 0x1n, text: 'nine.shstrtab', region: { read: false } },
  ];
  const res = await buildOmniboxCandidates(app, 'nine', {
    ja: () => true,
    queryStrings: async () => rows,
  });
  const strings = res.items.filter((it) => it.kind === 'search-strings');
  assert.equal(strings.length, 1);
  assert.equal(strings[0].title, '"nine"');
  assert.equal(strings[0].query, 'nine');
  assert.match(strings[0].subtitle, /0x200179/i);
});

test('call graph keeps a caller whose function start is unknown, labelled as a call site', () => {
  const program = {
    callersOf: (a) => (a === 0x474n ? [{ addr: null, site: 0x50cn, kind: 'direct' }] : []),
    functionRange: () => null,
    calleesOf: () => [],
  };
  const g = callGraph(program, null, 0x474n, { depth: 2, label: (a) => `fn_${a.toString(16)}`, siteLabel: (a) => `site_${a.toString(16)}` });
  assert.deepEqual(g.nodes.map((n) => n.lines[0]), ['fn_474', 'site_50c']);
  assert.deepEqual(g.edges.map((e) => [e.from, e.to]), [['1292', '1140']]);
});

test('entry path is found through a call site inside main', () => {
  const program = { callersOf: (a) => (a === 0x474n ? [{ addr: null, site: 0x50cn }] : []) };
  const nameOf = (a) => (a === 0x50cn ? '_main' : null);
  const r = findEntryPaths(program, nameOf, 0x474n);
  assert.deepEqual(r.paths.map((p) => [p.kind, p.nodes]), [['launch', [0x50cn, 0x474n]]]);
});

test('a miss in a partial string index sends "search all" to the Strings list', async () => {
  const app = { store: { get: (k) => (k === 'fileInfo' ? { name: 'a.elf' } : null) } };
  const partial = [];
  Object.defineProperty(partial, 'incomplete', { value: true });
  const res = await buildOmniboxCandidates(app, 'onlylater', { ja: () => true, queryStrings: async () => partial });
  const all = res.items.find((it) => it.kind === 'search-all');
  assert.equal(all?.preferScope, 'strings');
  const done = await buildOmniboxCandidates(app, 'onlylater', { ja: () => true, queryStrings: async () => [] });
  assert.equal(done.items.find((it) => it.kind === 'search-all')?.preferScope, 'functions');
});

test('xref labels do not read inherited object keys', async () => {
  const fs = await import('node:fs');
  const src = fs.readFileSync(new URL('../../js/ui/panels/navigation.js', import.meta.url), 'utf8');
  assert.match(src, /Object\.hasOwn\(XREF_KIND_TEXT, String\(kind\)\)/);
  assert.match(src, /Object\.hasOwn\(XREF_STATE_TEXT, String\(state\)\)/);
});

test('a non-ASCII miss in a partial string index opens the Strings list, a final miss does not', async () => {
  const app = { store: { get: (k) => (k === 'fileInfo' ? { name: 'a.elf' } : null) } };
  const partial = [];
  Object.defineProperty(partial, 'incomplete', { value: true });
  const res = await buildOmniboxCandidates(app, 'ステージ選択', { ja: () => true, queryStrings: async () => partial });
  assert.equal(res.items[0]?.kind, 'search-strings');
  assert.equal(res.items[0]?.query, 'ステージ選択');
  const done = await buildOmniboxCandidates(app, 'ステージ選択', { ja: () => true, queryStrings: async () => [] });
  assert.equal(done.items[0]?.kind, 'no-results-next');
});

test('strings list shows non-text code points as escapes and flags mostly-binary rows', async () => {
  const { visibleStringText } = await import('../../js/ui/primitives.js');
  const garbage = String.fromCodePoint(0xeeff, 0xffff, 0xe5ff, 0xffff, 0x100);
  const shown = visibleStringText(garbage);
  assert.equal(shown.text, '\\u{EEFF}\\u{FFFF}\\u{E5FF}\\u{FFFF}Ā');
  assert.equal(shown.suspicious, true);
  assert.deepEqual(visibleStringText('hello %s\n'), { text: 'hello %s\\n', suspicious: false });
  assert.deepEqual(visibleStringText('ステージ選択'), { text: 'ステージ選択', suspicious: false });
});

test('pseudo-C global names resolve to their data address', async () => {
  const { resolveGlobalTokenAddress } = await import('../../js/ui/product-base.js');
  assert.equal(resolveGlobalTokenAddress({}, 'dword_22045C'), 0x22045cn);
  assert.equal(resolveGlobalTokenAddress({}, 'off_10'), 0x10n);
  assert.equal(resolveGlobalTokenAddress({}, 'not a name'), null);
  assert.equal(resolveGlobalTokenAddress({}, ''), null);
});

test('pseudo-C string literals resolve to one string address, ambiguous ones do not', async () => {
  const { resolveStringLiteralAddress } = await import('../../js/ui/product-base.js');
  const app = {
    stringIndex: [
      { addr: 0x548n, text: 'Hello from the sample binary!' },
      { addr: 0x600n, text: 'line\n' },
      { addr: 0x700n, text: 'dup' },
      { addr: 0x710n, text: 'dup' },
    ],
  };
  assert.equal(resolveStringLiteralAddress(app, '"Hello from the sample binary!"'), 0x548n);
  assert.equal(resolveStringLiteralAddress(app, '"line\\n"'), 0x600n);
  assert.equal(resolveStringLiteralAddress(app, '"dup"'), null);
  assert.equal(resolveStringLiteralAddress(app, '"missing"'), null);
  assert.equal(resolveStringLiteralAddress({}, '"Hello from the sample binary!"'), null);
});

test('string literal addresses are read from the forms the decompiler passes', async () => {
  const { literalAddressFromRaw } = await import('../../js/ui/decompiler-provenance.js');
  assert.equal(literalAddressFromRaw('0x100000548'), 0x100000548n);
  assert.equal(literalAddressFromRaw('&global_548'), 0x548n);
  assert.equal(literalAddressFromRaw('global_548'), 0x548n);
  assert.equal(literalAddressFromRaw('0x548ULL'), 0x548n);
  assert.equal(literalAddressFromRaw('v1'), null);
});

test('touch long press opens the menu, ignores the mouse and a moving finger', async () => {
  const { attachTouchLongPress } = await import('../../js/ui/primitives.js');
  const el = new EventTarget();
  const pointer = (type, init) => Object.assign(new Event(type, { bubbles: true, cancelable: true }), { isPrimary: true, ...init });
  const fired = [];
  const detach = attachTouchLongPress(el, (event) => fired.push(event), { ms: 20 });
  const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

  el.dispatchEvent(pointer('pointerdown', { pointerType: 'mouse', clientX: 1, clientY: 1 }));
  await wait(40);
  assert.equal(fired.length, 0, 'mouse uses the normal right-click menu');

  el.dispatchEvent(pointer('pointerdown', { pointerType: 'touch', clientX: 10, clientY: 10 }));
  el.dispatchEvent(pointer('pointermove', { pointerType: 'touch', clientX: 40, clientY: 10 }));
  await wait(40);
  assert.equal(fired.length, 0, 'a scroll is not a long press');

  el.dispatchEvent(pointer('pointerdown', { pointerType: 'touch', clientX: 10, clientY: 12 }));
  el.dispatchEvent(pointer('pointerup', { pointerType: 'touch' }));
  await wait(40);
  assert.equal(fired.length, 0, 'a tap is not a long press');

  el.dispatchEvent(pointer('pointerdown', { pointerType: 'touch', clientX: 10, clientY: 12 }));
  await wait(40);
  assert.equal(fired.length, 1);
  assert.equal(fired[0].clientX, 10);
  assert.equal(fired[0].touchLongPress, true);

  // A native contextmenu right after (Android) must not open a second menu.
  const native = new Event('contextmenu', { bubbles: true, cancelable: true });
  el.dispatchEvent(native);
  assert.equal(native.defaultPrevented, true);
  const forwarded = Object.assign(new Event('contextmenu', { bubbles: true, cancelable: true }), { touchLongPress: true });
  el.dispatchEvent(forwarded);
  assert.equal(forwarded.defaultPrevented, false, 'a forwarded long press is not swallowed');

  detach();
  el.dispatchEvent(pointer('pointerdown', { pointerType: 'touch', clientX: 10, clientY: 12 }));
  await wait(40);
  assert.equal(fired.length, 1, 'detach removes the listeners');
});
