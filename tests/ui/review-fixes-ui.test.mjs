// Fixes from the independent review of the UI-light pass:
// 1. pseudo-C 「データの流れをたどる」 traces the line the menu was opened on,
//    not the line selected before;
// 2. arrow keys in the function tab bar do not open the アセンブリ tab (it
//    leaves the screen): they only move focus there; it controls no panel;
// 3. Back is no longer advertised on Esc;
// 4. the function ••• menu is one shared list on every tab (overview too);
// 5. menu() items can be checkboxes (role=menuitemcheckbox, aria-checked);
// 6. the variable rename clash check sees names in the folded preamble;
// 7. stale omnibox rows are dimmed, hidden when focus leaves, never dispatched;
// 8. search-code omnibox rows show their subtitle;
// 9. the ⓘ chip on a selected asm row is touch-only;
// 10. 整形表示 in the fallback toolbar; the preamble toggle's name is its label;
// 11. no leftover 「関連ビュー」 card in the base overview.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import test from 'node:test';
import { runInNewContext } from 'node:vm';

const read = (rel) => fs.readFileSync(new URL('../../' + rel, import.meta.url), 'utf8');

class FakeNode {
  constructor(nodeType = 1) { this.nodeType = nodeType; this.parentNode = null; this.childNodes = []; }
  get children() { return this.childNodes.filter((n) => n.nodeType === 1); }
  get isConnected() {
    let cur = this;
    while (cur) {
      if (cur === globalThis.document?.body || cur === globalThis.document?.documentElement) return true;
      cur = cur.parentNode;
    }
    return false;
  }
  contains(target) { let cur = target; while (cur) { if (cur === this) return true; cur = cur.parentNode; } return false; }
  append(...nodes) {
    for (const item of nodes) {
      if (item == null) continue;
      if (typeof item === 'string') { const tn = new FakeTextNode(item); tn.parentNode = this; this.childNodes.push(tn); continue; }
      if (item.nodeType === 11) { for (const child of [...item.childNodes]) { child.parentNode = this; this.childNodes.push(child); } item.childNodes.length = 0; continue; }
      if (item.parentNode) item.remove();
      item.parentNode = this;
      this.childNodes.push(item);
    }
  }
  prepend(...nodes) { for (const item of [...nodes].reverse()) { if (item == null) continue; if (item.parentNode) item.remove(); item.parentNode = this; this.childNodes.unshift(item); } }
  before(...nodes) {
    const parent = this.parentNode; if (!parent) return;
    for (const item of nodes) { if (item.parentNode) item.remove(); item.parentNode = parent; parent.childNodes.splice(parent.childNodes.indexOf(this), 0, item); }
  }
  after(...nodes) {
    const parent = this.parentNode; if (!parent) return;
    let idx = parent.childNodes.indexOf(this);
    for (const item of nodes) { if (item.parentNode) item.remove(); item.parentNode = parent; parent.childNodes.splice(++idx, 0, item); }
  }
  appendChild(node) { this.append(node); return node; }
  replaceChildren(...nodes) { for (const child of this.childNodes) child.parentNode = null; this.childNodes.length = 0; this.append(...nodes); }
  remove() { if (!this.parentNode) return; const idx = this.parentNode.childNodes.indexOf(this); if (idx >= 0) this.parentNode.childNodes.splice(idx, 1); this.parentNode = null; }
}
class FakeTextNode extends FakeNode {
  constructor(text) { super(3); this._text = String(text); }
  get textContent() { return this._text; }
  set textContent(v) { this._text = String(v); }
}
class FakeFragment extends FakeNode { constructor() { super(11); } }
class FakeClassList {
  constructor() { this.set = new Set(); }
  _sync(str) { this.set = new Set(String(str || '').split(/\s+/).filter(Boolean)); }
  add(...names) { for (const n of names) if (n) this.set.add(n); }
  remove(...names) { for (const n of names) this.set.delete(n); }
  contains(name) { return this.set.has(name); }
  toggle(name, force) {
    const on = force === undefined ? !this.set.has(name) : !!force;
    if (on) this.set.add(name); else this.set.delete(name);
    return on;
  }
}
class FakeElement extends FakeNode {
  constructor(tag) {
    super(1);
    this.tagName = String(tag).toUpperCase();
    this.classList = new FakeClassList();
    this.attributes = new Map();
    this.listeners = new Map();
    this.style = { setProperty() {} };
    this.dataset = {};
    this.value = '';
    this.disabled = false;
    this.hidden = false;
    this.tabIndex = -1;
    this.title = '';
    this.id = '';
    this.type = '';
  }
  get className() { return [...this.classList.set].join(' '); }
  set className(v) { this.classList._sync(v); }
  setAttribute(k, v) { const val = String(v); this.attributes.set(k, val); if (k === 'id') this.id = val; if (k === 'hidden') this.hidden = true; }
  getAttribute(k) { return this.attributes.has(k) ? this.attributes.get(k) : null; }
  removeAttribute(k) { this.attributes.delete(k); if (k === 'hidden') this.hidden = false; }
  get textContent() { return this.childNodes.map((n) => n.textContent).join(''); }
  set textContent(v) { for (const c of this.childNodes) c.parentNode = null; this.childNodes = []; if (v !== '' && v != null) this.append(String(v)); }
  addEventListener(type, fn) { if (!this.listeners.has(type)) this.listeners.set(type, new Set()); this.listeners.get(type).add(fn); }
  removeEventListener(type, fn) { this.listeners.get(type)?.delete(fn); }
  dispatchEvent(ev) {
    const event = { target: this, currentTarget: this, defaultPrevented: false, preventDefault() { this.defaultPrevented = true; }, stopPropagation() {}, ...ev };
    for (const fn of [...(this.listeners.get(event.type) || [])]) fn(event);
    return !event.defaultPrevented;
  }
  click() { this.dispatchEvent({ type: 'click' }); }
  focus() { if (globalThis.document) globalThis.document.activeElement = this; }
  closest(selector) {
    const cls = selector.startsWith('.') ? selector.slice(1) : null;
    let cur = this;
    while (cur && cur.nodeType === 1) {
      if (cls ? cur.classList.contains(cls) : cur.tagName?.toLowerCase() === selector.toLowerCase()) return cur;
      cur = cur.parentNode;
    }
    return null;
  }
  getBoundingClientRect() { return { left: 0, top: 0, right: 200, bottom: 40, width: 200, height: 40, x: 0, y: 0 }; }
  querySelectorAll(selector) {
    const out = [];
    const cls = selector.startsWith('.') ? selector.slice(1) : null;
    const walk = (node) => {
      for (const ch of node.children) {
        if (cls ? ch.classList.contains(cls) : ch.tagName.toLowerCase() === selector.toLowerCase()) out.push(ch);
        walk(ch);
      }
    };
    walk(this);
    return out;
  }
  querySelector(selector) { return this.querySelectorAll(selector)[0] || null; }
}

function installFakeDom({ hoverNone = false } = {}) {
  const prev = { document: globalThis.document, window: globalThis.window, raf: globalThis.requestAnimationFrame };
  const overlays = new FakeElement('div');
  overlays.id = 'overlays';
  const doc = {
    body: new FakeElement('body'),
    documentElement: new FakeElement('html'),
    activeElement: null,
    createElement: (tag) => new FakeElement(tag),
    createTextNode: (text) => new FakeTextNode(text),
    createDocumentFragment: () => new FakeFragment(),
    getElementById: (id) => (id === 'overlays' ? overlays : null),
    addEventListener() {},
    removeEventListener() {},
    querySelector: () => null,
    querySelectorAll: () => [],
  };
  doc.body.append(overlays);
  globalThis.document = doc;
  globalThis.window = {
    innerWidth: 1024,
    innerHeight: 1366,
    addEventListener() {},
    removeEventListener() {},
    matchMedia: (q) => ({ matches: hoverNone && /hover:\s*none/.test(q), addEventListener() {}, removeEventListener() {} }),
  };
  globalThis.requestAnimationFrame = () => 0;
  return {
    overlays,
    restore() {
      globalThis.document = prev.document;
      globalThis.window = prev.window;
      globalThis.requestAnimationFrame = prev.raf;
    },
  };
}

const { createDecompilerProvenanceView, codeElementHasIdentifier } = await import('../../js/ui/decompiler-provenance.js');
const { menu, closeMenu, closeAllSheets } = await import('../../js/ui.js');
const { tabs } = await import('../../js/ui/primitives.js');
const { functionActionMenuItems, pseudocodeHasIdentifier } = await import('../../js/ui/product-base.js');

const productBase = read('js/ui/product-base.js');

test('1. data slice from a token menu traces that token\'s line, not the previously selected one', async () => {
  const dom = installFakeDom();
  try {
    const lines = [
      { kind: 'sig', indent: 0, text: 'int search(int *a1)' },
      { kind: 'ctrl', indent: 0, text: '{' },
      { kind: 'stmt', indent: 1, text: 't1 = t3;', addr: '0x2102f4' },
      { kind: 'stmt', indent: 1, text: 't6 = a1[t5];', addr: '0x210304' },
      { kind: 'ctrl', indent: 0, text: '}' },
    ];
    const query = { value: { pseudocode: lines.map((l) => '    '.repeat(l.indent) + l.text).join('\n'), lines } };
    const ac = new AbortController();
    const view = createDecompilerProvenanceView(query, { text: (ja) => ja, signal: ac.signal });
    const rows = view.code.querySelectorAll('.ui-pseudocode-line');
    const rowA = rows.find((r) => /t1 = t3;/.test(r.textContent));
    const rowB = rows.find((r) => /t6 = a1\[t5\];/.test(r.textContent));
    assert.ok(rowA && rowB, 'both code rows are rendered');
    rowA.click();
    assert.equal(view.selectedAddress(), 0x2102f4n, 'clicking a line selects it');
    // The menu target is a token inside the other row.
    const token = rowB.children[0] || rowB;
    assert.equal(typeof view.selectLineAt, 'function', 'the view can act on the row under a menu event');
    assert.equal(await view.selectLineAt(token), 0x210304n);
    assert.equal(view.selectedAddress(), 0x210304n, 'that row becomes the selected one');
    assert.equal(rowB.classList.contains('selected'), true);
    assert.equal(rowA.classList.contains('selected'), false);
    // A row with no instruction (the signature) has no address of its own.
    assert.equal(await view.selectLineAt(rows.find((r) => /int search/.test(r.textContent))), null);
    ac.abort();
    view.destroy();
  } finally {
    dom.restore();
  }
  // The slice item uses the line of the event, not selectedPseudocodeAddress().
  const sliceItem = productBase.slice(productBase.indexOf("text('データの流れをたどる（Shift+S）'"), productBase.indexOf("...touchLineCopyItems(event),", productBase.indexOf("text('データの流れをたどる（Shift+S）'")));
  assert.match(sliceItem, /pseudocodeLineAddressAt\(menuTarget\)/);
  assert.doesNotMatch(sliceItem, /selectedPseudocodeAddress\(\)/);
});

test('2. arrow keys move focus onto the アセンブリ tab without opening it; it controls no panel', () => {
  const dom = installFakeDom();
  try {
    const items = [
      { id: 'overview', label: '概要' },
      { id: 'pseudocode', label: '疑似C' },
      { id: 'assembly', label: 'アセンブリ', route: 'code' },
      { id: 'flow', label: 'フロー' },
    ];
    const changes = [];
    const strip = tabs(items, 'pseudocode', (id) => changes.push(id), { panelId: 'ui-function-panel', label: 'Function views' });
    const root = strip.classList?.contains('ui-tabs') ? strip : (strip.querySelector('.ui-tabs') || strip);
    document.body.append(root);
    const buttons = root.children.filter((c) => c.getAttribute('role') === 'tab');
    assert.equal(buttons.length, 4);
    const [, pseudo, asm, flow] = buttons;
    assert.equal(asm.getAttribute('aria-controls'), null, 'the route tab controls no panel here');
    assert.equal(asm.dataset.route, 'code');
    assert.equal(pseudo.getAttribute('aria-controls'), 'ui-function-panel');
    const key = (k) => root.dispatchEvent({ type: 'keydown', key: k });
    pseudo.focus();
    key('ArrowRight');
    assert.deepEqual(changes, [], 'ArrowRight onto アセンブリ does not leave the screen');
    assert.equal(document.activeElement, asm, 'focus moved to アセンブリ');
    key('ArrowRight');
    assert.deepEqual(changes, ['flow'], 'the next panel tab still activates on arrow');
    assert.equal(document.activeElement, flow);
    asm.focus();
    asm.click();
    assert.deepEqual(changes, ['flow', 'assembly'], 'a click (Enter/Space on a button) opens it');
    asm.focus();
    key('End');
    assert.deepEqual(changes.at(-1), 'flow');
  } finally {
    dom.restore();
  }
});

test('3. Back is not advertised on Esc any more', () => {
  const secondary = read('js/ui/secondary.js');
  assert.doesNotMatch(productBase, /Alt\+← \/ Esc|Alt\+Left \/ Esc/);
  assert.match(productBase, /前の画面へ戻る（Alt\+← \/ ⌘\[）/);
  const help = secondary.slice(secondary.indexOf('const shortcutItems = ['), secondary.indexOf('];', secondary.indexOf('const shortcutItems = [')));
  const backRow = help.split('\n').find((l) => /戻る/.test(l));
  assert.ok(backRow, 'the help table still lists Back');
  assert.doesNotMatch(backRow, /Esc/);
});

test('4. the function ••• menu is one list, the same on the overview and the other tabs', () => {
  const app = { symbols: { nameAt: () => 'search' }, v6: { openManualRecoveryPopover() {} }, store: { get: () => ({}) } };
  const labels = functionActionMenuItems(app, 0x210000n).map((it) => it.label);
  assert.equal(labels.length, 5);
  assert.match(labels[0], /名前を付ける|Rename/);
  assert.match(labels[1], /メモを書く|Comment/);
  assert.match(labels[2], /ブックマークメモ|bookmark note/);
  assert.match(labels[3], /パッチ|Patch/);
  assert.match(labels[4], /手動で復元する|Manual recovery/);
  const withView = functionActionMenuItems(app, 0x210000n, { viewItems: [{ label: '整形表示', checked: true, action() {} }] });
  assert.ok(withView.some((it) => it.header != null), 'display toggles come under a 「表示」 header');
  const hardened = read('js/ui/product-hardened.js');
  const overviewMenu = hardened.slice(hardened.indexOf("ariaLabel: text('関数の操作', 'Function actions')"), hardened.indexOf("const s = screen(currentFunctionName(app, address)"));
  assert.match(overviewMenu, /menu\(functionActionMenuItems\(app, address,/);
  assert.doesNotMatch(overviewMenu, /showPatches|showRename/, 'no second copy of the list');
  const baseMenu = productBase.slice(productBase.indexOf("ariaLabel: text('関数の操作', 'Function actions')"), productBase.indexOf("const s = screen(functionName(app, addr), { id: 'function', subtitle: addressText(addr), actions });"));
  assert.match(baseMenu, /menu\(functionActionMenuItems\(app, addr,/);
});

test('5. menu() checkbox items carry their state for assistive tech', () => {
  const dom = installFakeDom();
  try {
    menu([
      { label: '整形表示', checked: true, action() {} },
      { label: '解説', checked: false, action() {} },
      { label: 'コピー', action() {} },
    ], 10, 10);
    const m = dom.overlays.children.find((c) => c.classList.contains('menu'));
    const items = m.children.filter((c) => c.tagName === 'BUTTON');
    assert.deepEqual(items.map((b) => b.getAttribute('role')), ['menuitemcheckbox', 'menuitemcheckbox', 'menuitem']);
    assert.deepEqual(items.map((b) => b.getAttribute('aria-checked')), ['true', 'false', null]);
    const mark = items[0].children.find((c) => c.classList.contains('menu-check'));
    assert.equal(mark?.textContent, '✓');
    assert.equal(mark.getAttribute('aria-hidden'), 'true');
    closeMenu();
  } finally {
    dom.restore();
  }
  const prov = read('js/ui/decompiler-provenance.js');
  const vm = prov.slice(prov.indexOf('viewMenuItems: () =>'), prov.indexOf('addressLookup:'));
  assert.match(vm, /checked: node\.getAttribute\('aria-pressed'\) === 'true'/);
  assert.doesNotMatch(vm, /'✓ '/);
});

test('6. the rename clash check sees names declared only in the folded preamble', () => {
  const dom = installFakeDom();
  try {
    const lines = [
      { kind: 'decl', indent: 0, text: 'uint8_t __hex_unk_ro_200179[4] = { 1, 2, 3, 4 };' },
      { kind: 'sig', indent: 0, text: 'int f(int a1)' },
      { kind: 'ctrl', indent: 0, text: '{' },
      { kind: 'stmt', indent: 1, text: 'puts("quoted_name"); // commented_name' },
      { kind: 'stmt', indent: 1, text: 'return a1;' },
      { kind: 'ctrl', indent: 0, text: '}' },
    ];
    const query = { value: { pseudocode: lines.map((l) => '    '.repeat(l.indent) + l.text).join('\n'), lines } };
    const ac = new AbortController();
    const view = createDecompilerProvenanceView(query, { text: (ja) => ja, signal: ac.signal });
    const host = document.createElement('div');
    host.append(view.root);
    // The preamble is folded: its row is plain text, no per-name tokens.
    assert.match(view.code.textContent, /__hex_unk_ro_200179/);
    assert.equal(pseudocodeHasIdentifier('__hex_unk_ro_200179', host), true);
    assert.equal(pseudocodeHasIdentifier('a1', host), true);
    assert.equal(pseudocodeHasIdentifier('__hex_unk_ro_2001', host), false, 'whole identifiers only');
    assert.equal(pseudocodeHasIdentifier('quoted_name', host), false, 'not inside a string literal');
    assert.equal(pseudocodeHasIdentifier('commented_name', host), false, 'not inside a comment');
    // The answer is kept off the element (no expando), keyed by it instead.
    assert.equal(Object.hasOwn(view.code, '_hasIdentifier'), false);
    assert.equal(codeElementHasIdentifier(view.code, 'a1'), true);
    assert.equal(codeElementHasIdentifier(document.createElement('div'), 'a1'), null);
    ac.abort();
    view.destroy();
  } finally {
    dom.restore();
  }
});

test('7. stale omnibox rows look stale, leave with the focus, and are never dispatched', () => {
  const css = read('css/components.css');
  assert.match(css, /\.ui-command-results\[data-stale="true"\] \.ui-command-result \{[^}]*opacity/);
  const center = productBase.slice(productBase.indexOf('export function installCommandCenter('), productBase.indexOf('export function installProductUI('));
  const rowClick = center.slice(center.indexOf("li.addEventListener('click'"), center.indexOf('results.append(li);'));
  assert.match(rowClick, /if \(resultsAreStale\(\)\) \{[\s\S]*?return;[\s\S]*?\}\s*openDropdownItem/);
  const refresh = center.slice(center.indexOf('const refreshDropdown = async () => {'), center.indexOf('const scheduleDropdown = () => {'));
  const bails = refresh.match(/document\.activeElement !== input\)[^\n]*/g) || [];
  assert.equal(bails.length, 2);
  for (const bail of bails) assert.match(bail, /if \(resultsAreStale\(\)\) hideResults\(\); return;/);
  assert.ok(center.includes("input.addEventListener('blur', hideResults);"));
});

test('8. search-code omnibox rows show their subtitle on the right', () => {
  const center = productBase.slice(productBase.indexOf('const rightText = ('), productBase.indexOf("const right = h('span', 'ui-command-result-addr mono', rightText);"));
  assert.match(center, /item\.kind === 'search-code'/);
});

test('9. the ⓘ chip on a selected asm row is shown on touch only', () => {
  const css = read('css/app.css');
  const at = css.indexOf('content: "ⓘ";');
  const before = css.slice(0, at);
  const lastMedia = before.lastIndexOf('@media');
  const lastClose = before.lastIndexOf('\n}');
  assert.ok(lastMedia > lastClose, 'the rule sits inside a media block');
  assert.match(before.slice(lastMedia), /^@media \(pointer: coarse\) \{/);
});

test('10. 整形表示 in the fallback toolbar; the preamble toggle is named by its visible label', () => {
  assert.doesNotMatch(productBase, /text\('Clean View', 'Clean View'\)/);
  assert.match(productBase, /const cleanToggle = uiButton\(text\('整形表示', 'Clean View'\)/);
  const dom = installFakeDom();
  try {
    const lines = [
      { kind: 'decl', indent: 0, text: '#define FOO 1' },
      { kind: 'sig', indent: 0, text: 'int f(int a1)' },
      { kind: 'ctrl', indent: 0, text: '{' },
      { kind: 'stmt', indent: 1, text: 'return a1;' },
      { kind: 'ctrl', indent: 0, text: '}' },
    ];
    const query = { value: { pseudocode: 'x', lines } };
    const ac = new AbortController();
    const view = createDecompilerProvenanceView(query, { text: (ja) => ja, signal: ac.signal, hostViewMenu: true });
    const bar = view.foldBar;
    assert.equal(bar.getAttribute('aria-label'), null, 'no aria-label that differs from the visible words');
    const spoken = bar.childNodes.filter((n) => n.nodeType !== 1 || n.getAttribute('aria-hidden') !== 'true').map((n) => n.textContent).join('').trim();
    assert.equal(spoken, '関数前の定義 1行');
    bar.click();
    assert.equal(bar.getAttribute('aria-expanded'), 'true');
    assert.equal(bar.getAttribute('aria-label'), null);
    ac.abort();
    view.destroy();
  } finally {
    dom.restore();
  }
});

test('11. the base overview has no leftover 「関連ビュー」 card', () => {
  assert.doesNotMatch(productBase, /text\('関連ビュー', 'Related views'\)/);
});

// Second review round:
// 12. `> rename` / `> xrefs` / `> slice` / `> recover` on a function screen act
//     on the function shown, not on the listing's last selection;
// 13. a local renamed to a data symbol's name is still offered as a variable;
// 14. two addresses that read as the same string literal leave it unlinked;
// 15. a variable name the pseudo-C cannot show is refused before it is saved.
const pbMod = await import('../../js/ui/product-base.js');
const provMod = await import('../../js/ui/decompiler-provenance.js');

test('12. commands on a function screen target the function shown, the listing its selected row', () => {
  assert.equal(typeof pbMod.commandFunctionTarget, 'function', 'one shared target resolver');
  assert.equal(typeof pbMod.commandLineTarget, 'function');
  const MAIN = 0x1000n;
  const FOO = 0x2000n;
  const ROW = 0x1010n;
  // The listing still has a row of main selected (a callee link in pseudo-C
  // opened foo without moving it).
  const app = {
    viewer: { selectedRow: 3, rowAddress: () => ROW },
    store: { get: (k) => (k === 'currentRegion' ? { vmAddr: MAIN, exec: true } : null) },
    symbols: { functionCount: 2, functionAt: (a) => (a >= MAIN && a < FOO ? { start: MAIN } : { start: FOO }) },
  };
  const fnRoute = { route: { id: 'function' }, params: { address: FOO.toString(), tab: 'pseudocode' } };
  const codeRoute = { route: { id: 'code' }, params: {} };
  assert.equal(pbMod.commandFunctionTarget(app, fnRoute), FOO);
  assert.equal(pbMod.commandLineTarget(app, fnRoute), FOO);
  assert.equal(pbMod.commandFunctionTarget(app, codeRoute), MAIN, 'the listing: the function of the selected row');
  assert.equal(pbMod.commandLineTarget(app, codeRoute), ROW, 'the listing: the selected row itself');
  assert.equal(pbMod.commandFunctionTarget(app, null), MAIN);
  // The omnibox commands and the shortcuts use the same resolver.
  const run = productBase.slice(productBase.indexOf('const runCommand = (intent) => {'), productBase.indexOf('const showNoResultsNextActions'));
  for (const cmd of ['type', 'slice', 'recover', 'pseudocode', 'rename', 'xrefs']) {
    const at = run.indexOf(`case '${cmd}':`);
    assert.ok(at >= 0, cmd);
    const body = run.slice(at, run.indexOf('return true;', at));
    assert.match(body, /command(Function|Line)Target\(app, router\.current\)/, `${cmd} resolves through the shared target`);
    assert.doesNotMatch(body, /currentFunctionAddr\(app\)/, `${cmd} does not read the listing selection directly`);
  }
  assert.match(productBase, /const activeFnAddr = \(\) => commandFunctionTarget\(app, curRoute\) \?\? currentAddress\(app\);/);
  assert.match(productBase, /const activeLineAddr = \(\) => commandLineTarget\(app, curRoute\);/);
});

test('REG-LISTING-TARGET: commands follow a visible selection or the top row, even across functions', () => {
  const code = { route: { id: 'code' } };
  const base = 0x100000440n;
  const boundary = base + 0x50n;
  const viewer = {
    selectedRow: 0, topRow: () => 31, visibleRows: () => 4,
    rowAddress: (row) => base + 4n * BigInt(row),
  };
  const app = {
    viewer,
    store: { get: (key) => ({ currentRegion: { vmAddr: base, exec: true }, currentAddress: base })[key] },
    symbols: { functionCount: 2, functionAt: (addr) => ({ start: addr < boundary ? base : boundary }) },
  };
  // The store can still have the old top address until the next render.
  assert.equal(pbMod.commandLineTarget(app, code), 0x1000004bcn);
  assert.equal(pbMod.commandFunctionTarget(app, code), boundary);
  viewer.selectedRow = 34;
  assert.equal(pbMod.commandLineTarget(app, code), viewer.rowAddress(34), 'last visible row');
  viewer.selectedRow = 35;
  assert.equal(pbMod.commandLineTarget(app, code), viewer.rowAddress(31), 'first row below the viewport');
  viewer.selectedRow = -1;
  assert.equal(pbMod.commandLineTarget(app, code), viewer.rowAddress(31), 'no selection');
  viewer.topRow = () => 2n ** 54n + 1n;
  viewer.selectedRow = viewer.topRow() - 1n;
  assert.equal(pbMod.commandLineTarget(app, code), viewer.rowAddress(viewer.topRow()), 'exact large row identities');
});

test('13. a local renamed to a data symbol\'s name is offered as a variable, not as the global', () => {
  const dom = installFakeDom();
  try {
    const FN = 0x1000n;
    const DATA = 0x5000n;
    const app = {
      symbols: { names: ['main', 'counter'], addrs: [FN, DATA], nameAt: (a) => (a === FN ? 'main' : a === DATA ? 'counter' : null) },
      store: { get: (k) => (k === 'regions' ? [{ vmAddr: DATA, vmSize: 0x100n, size: 0x100, exec: false, name: '__data' }] : null) },
      notes: { vars: new Map() },
    };
    assert.equal(pbMod.resolveGlobalTokenAddress(app, 'counter'), DATA, 'precondition: `counter` names a data symbol');
    const tokenEl = (name) => {
      const tok = {
        classList: { contains: (c) => c === 'tok-id' },
        getAttribute: (k) => (k === 'data-tok' ? name : null),
        textContent: name,
        closest: (sel) => (sel === '[data-tok]' ? tok : null),
      };
      return tok;
    };
    // Not renamed: the global use of `counter` is the global.
    assert.equal(pbMod.resolvePseudocodeTokenTarget(app, FN, tokenEl('counter'))?.kind, 'global');
    // The user renamed this function's v3 to `counter`.
    app.notes.vars.set(`${FN.toString()}:v3`, 'counter');
    const hit = pbMod.resolvePseudocodeTokenTarget(app, FN, tokenEl('counter'));
    assert.equal(hit?.kind, 'local');
    assert.equal(hit.varKey, 'v3');
    assert.equal(hit.displayName, 'counter');
    assert.equal(hit.notesKey, `${FN.toString()}:v3`);
  } finally {
    dom.restore();
  }
  // The tap toolbar's global actions skip it too.
  const actions = productBase.slice(productBase.indexOf('tokenActions:(token) => {'), productBase.indexOf('const globalAddr = resolveGlobalTokenAddress(app, token);'));
  assert.match(actions, /functionVarNames\(app, addr\)\.values\(\)\) if \(name === token\) return null;/);
});

test('14. a string literal that two addresses decode to is not linked to either', () => {
  const dom = installFakeDom();
  try {
    const lines = [
      { kind: 'sig', indent: 0, text: 'int f(void)' },
      { kind: 'ctrl', indent: 0, text: '{' },
      { kind: 'stmt', indent: 1, text: 'puts((const char *)0x2000);', addr: '0x1000' },
      { kind: 'stmt', indent: 1, text: 'puts((const char *)0x3000);', addr: '0x1004' },
      { kind: 'stmt', indent: 1, text: 'puts((const char *)0x4000);', addr: '0x1008' },
      { kind: 'stmt', indent: 1, text: 'return 0;', addr: '0x100c' },
      { kind: 'ctrl', indent: 0, text: '}' },
    ];
    const strings = new Map([[0x2000n, 'dup'], [0x3000n, 'dup'], [0x4000n, 'uniq']]);
    const stringAt = (raw) => strings.get(provMod.literalAddressFromRaw(raw)) ?? null;
    const opened = [];
    const query = { value: { lines } };
    const ac = new AbortController();
    const view = createDecompilerProvenanceView(query, {
      text: (ja) => ja, signal: ac.signal, stringAt,
      onOpenString: (addr, literal) => opened.push([addr, literal]),
    });
    assert.match(view.code.textContent, /"dup"[\s\S]*"dup"[\s\S]*"uniq"/, 'the literals are shown');
    const links = view.code.querySelectorAll('.tok-str-link');
    assert.deepEqual(links.map((l) => [l.textContent, l.getAttribute('data-str-addr')]), [['"uniq"', '0x4000']]);
    ac.abort();
    view.destroy();
  } finally {
    dom.restore();
  }
});

test('15. a variable name the pseudo-C cannot show is refused before it is saved', () => {
  assert.equal(provMod.isPseudocodeVarName('remaining'), true);
  assert.equal(provMod.isPseudocodeVarName('_x$1'), true);
  assert.equal(provMod.isPseudocodeVarName('残り回数'), false);
  assert.equal(provMod.isPseudocodeVarName('1st'), false);
  assert.equal(provMod.isPseudocodeVarName('int'), false, 'the decompiler overlay refuses C keywords too');
  // The view and the decompiler agree: a keyword is not applied either.
  assert.deepEqual(provMod.applyUserVarNames(['v1 = 0;'], new Map([['v1', 'int']])), ['v1 = 0;']);
  assert.deepEqual(provMod.applyUserVarNames(['v1 = 0;'], new Map([['v1', 'left']])), ['left = 0;']);
  const dom = installFakeDom();
  try {
    const saved = [];
    const app = { notes: { varName: () => null, setVarName: (...args) => { saved.push(args); return true; } } };
    const sheet = pbMod.showVarRename(app, 0x1000n, 'v3', { displayName: 'v3' });
    assert.ok(sheet, 'the rename sheet opens');
    const find = (node, tag) => {
      for (const ch of node.children || []) {
        if (ch.tagName === tag) return ch;
        const deep = find(ch, tag);
        if (deep) return deep;
      }
      return null;
    };
    const input = find(sheet.body, 'INPUT');
    input.value = '残り回数';
    input.dispatchEvent({ type: 'keydown', key: 'Enter' });
    assert.deepEqual(saved, [], 'not saved');
    const toastEl = dom.overlays.children.find((c) => c.classList.contains('toast'));
    assert.match(toastEl?.textContent || '', /変数名に使えません/);
    input.value = 'remaining';
    input.dispatchEvent({ type: 'keydown', key: 'Enter' });
    assert.equal(saved.length, 1);
    assert.equal(saved[0][2], 'remaining');
  } finally {
    closeAllSheets();
    dom.restore();
  }
});

test('16. session restore banner floats as an auto-dismissing overlay toast without reserving layout grid rows', () => {
  const componentsCss = read('css/components.css');
  const themeCss = read('css/theme.css');
  const nativeCss = read('css/native.css');
  const mobileCss = read('css/mobile.css');

  // Floating overlay styling takes zero layout grid height.
  assert.match(componentsCss, /\.product-ui-ready \.ui-delta-strip\s*\{[\s\S]*?position:\s*fixed;/);
  assert.doesNotMatch(themeCss, /\.app\s*>\s*\.ui-delta-strip\s*\{\s*grid-area:/);
  assert.doesNotMatch(nativeCss, /\.app\s*>\s*\.ui-delta-strip\s*\{\s*grid-area:/);
  assert.match(mobileCss, /\.product-ui-ready \.ui-delta-strip\s*\{[^}]*bottom:\s*calc\(64px/);

  // Stable restore token dedupe, 6s auto-dismiss, hover/focus pause, navigation dismiss, and cleanup on destroy.
  assert.match(productBase, /const DELTA_STRIP_AUTO_DISMISS_MS = 6000;/);
  assert.match(productBase, /const deltaTokenOf = \(info, count\) =>/);
  assert.match(productBase, /deltaStrip\.addEventListener\('pointerenter'/);
  assert.match(productBase, /deltaStrip\.addEventListener\('focusin'/);
  assert.match(productBase, /if \(!deltaStrip\.hidden\) dismissDeltaStrip\(\);/);
  assert.match(productBase, /const destroy = \(\) => \{\s*\n\s*clearDeltaDismissTimer\(\);/);
});

test('17. Explorer and Results subscribe to auto-analysis stage/report updates and sync library filter state', () => {
  const productHardened = read('js/ui/product-hardened.js');
  const sidebar = read('js/ui/function-sidebar.js');

  assert.match(productBase, /document\.addEventListener\('hex:auto-analysis-stage', onAutoAnalysisStage\)/);
  assert.match(productBase, /document\.addEventListener\('hex:ui-resume-changed', onUiResumeChanged\)/);
  assert.match(productBase, /document\.removeEventListener\('hex:auto-analysis-stage', onAutoAnalysisStage\)/);
  assert.match(productBase, /document\.removeEventListener\('hex:ui-resume-changed', onUiResumeChanged\)/);
  assert.match(sidebar, /app\.uiResume\?\.explorerHideLibrary === false/);
  assert.match(sidebar, /document\.addEventListener\('hex:ui-resume-changed', onUiResumeChanged\)/);
  assert.match(productHardened, /document\.addEventListener\('hex:auto-report-updated', onReportUpdated\)/);
  assert.match(productHardened, /document\.removeEventListener\('hex:auto-report-updated', onReportUpdated\)/);
  assert.match(productHardened, /staged\.overviewRunning/);
});

test('a repeated restore token does not re-arm the toast across UI updates', () => {
  const section = (start, end) => {
    const first = productBase.indexOf(start);
    const last = productBase.indexOf(end, first + 1);
    assert.ok(first >= 0 && last > first);
    return productBase.slice(first, last);
  };
  let now = 0, serial = 0;
  const tasks = new Map();
  const app = { backend: { gen: 7 }, lastDeltaRestore: { key: 'fixture', updatedAt: 1, count: 3 } };
  const advance = (ms) => {
    const end = now + ms;
    let next;
    while ((next = [...tasks].sort((a,b) => a[1].at - b[1].at)[0]) && next[1].at <= end) {
      const [id, task] = next;
      now = task.at;
      tasks.delete(id);
      task.callback();
    }
    now = end;
  };
  const code = section('  const DELTA_STRIP_AUTO_DISMISS_MS', '  const deltaExportBtn')
    + section('  const deltaTokenOf =', '  let lastRouteId')
    + '\n({ syncDeltaStrip, deltaStrip })';
  const { syncDeltaStrip, deltaStrip } = runInNewContext(code, {
    app,
    h: () => ({ hidden: false, listeners: new Map(), setAttribute() {}, addEventListener(k, callback) { this.listeners.set(k, callback); } }),
    deltaCountOf: (o) => o.count,
    text: (_j,e) => e,
    syncNavButtons() {},
    resolveRestoredRoutePath: (s) => s,
    userNavigatedSinceFileOpen: false,
    router: { started: false },
    setTimeout(callback, delay) { tasks.set(++serial, { at: now + delay, callback }); return serial; },
    clearTimeout: (id) => tasks.delete(id),
  });
  syncDeltaStrip();
  for (let i = 0; i < 5; i++) {
    advance(1000);
    app.lastDeltaRestore = { ...app.lastDeltaRestore };
    syncDeltaStrip();
  }
  advance(1000);
  assert.equal(deltaStrip.hidden, true, 'same-token updates cannot postpone the six-second dismissal');
  syncDeltaStrip();
  assert.equal(deltaStrip.hidden, true, 'same token cannot resurrect a dismissed toast');
  app.lastDeltaRestore = { ...app.lastDeltaRestore, updatedAt: 2 };
  syncDeltaStrip();
  advance(3000);
  deltaStrip.listeners.get('pointerenter')();
  advance(10000);
  assert.equal(deltaStrip.hidden, false);
  deltaStrip.listeners.get('pointerleave')();
  advance(5999);
  assert.equal(deltaStrip.hidden, false);
  advance(1);
  assert.equal(deltaStrip.hidden, true);
  app.lastDeltaRestore = { ...app.lastDeltaRestore, updatedAt: 3 };
  syncDeltaStrip();
  advance(4000);
  app.lastDeltaRestore = { ...app.lastDeltaRestore, updatedAt: 4 };
  syncDeltaStrip();
  advance(2000);
  assert.equal(deltaStrip.hidden, false, 'new token gets its own full window');
  advance(4000);
  assert.equal(deltaStrip.hidden, true);
});
