// iPad / touch comfort pass:
// - renaming a local that only the display passes create (`a1_i32`) really
//   renames it, instead of toasting success with the old name still shown;
// - the asm row menu is short (everyday actions + 「その他…」) and drops
//   keyboard hints such as "(Space)" on screens without hover;
// - the pseudo-C display toggles join the function "•••" menu (「表示」), and
//   「Clean View」 reads 「整形表示」;
// - data slice and manual recovery are reachable without a keyboard;
// - identifier / address inputs turn off iOS autocapitalize / autocorrect;
// - 解説 on an architecture without notes keeps one-line rows;
// - touch-only CSS for 44px targets, docked AI button, and the asm/hex switch
//   in the address bar on wide screens.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import test from 'node:test';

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
  focus() {}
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

const { applyUserVarNames, createDecompilerProvenanceView } = await import('../../js/ui/decompiler-provenance.js');
const { stripKeyHint, closeMenu, tapRow, menu } = await import('../../js/ui.js');
const { plainTextInput } = await import('../../js/ui/primitives.js');
const { COMMANDS } = await import('../../js/ai/interaction/omnibox.js');
const { CodeViewer } = await import('../../js/viewer.js');
const { instructionMenu } = await import('../../js/panels-base.js');
const { functionVarNames, savedPrototypeNotice } = await import('../../js/ui/product-base.js');

test('user names reach identifiers the decompiler left behind, never strings, comments or clashes', () => {
  const lines = [
    { kind: 'decl', text: 'int a1_i32 = a1; // a1_i32 copy' },
    { kind: 'stmt', text: 'if ( a1_i32 <= 3 ) puts("a1_i32");' },
    { kind: 'stmt', text: "c = 'a'; /* a1_i32 */ a1_i32x = 0x1fa1_i32;" },
  ];
  const out = applyUserVarNames(lines, new Map([['a1_i32', 'idx']]));
  assert.deepEqual(out.map((l) => l.text), [
    'int idx = a1; // a1_i32 copy',
    'if ( idx <= 3 ) puts("a1_i32");',
    "c = 'a'; /* a1_i32 */ a1_i32x = 0x1fa1_i32;",
  ]);
  // A name that already exists in the function is not applied (no silent clash).
  assert.equal(applyUserVarNames(lines, new Map([['a1_i32', 'a1']])), lines);
  // Names the decompiler already applied (key gone from the text) do nothing.
  assert.equal(applyUserVarNames(lines, new Map([['a2', 'rhs']])), lines);
  // Multi-line strings keep their line structure.
  assert.equal(applyUserVarNames('int a1_i32;\n// a1_i32\nreturn a1_i32;', new Map([['a1_i32', 'idx']])), 'int idx;\n// a1_i32\nreturn idx;');
});

test('functionVarNames reads only the given function from notes', () => {
  const app = { notes: { vars: new Map([['2163164:a1_i32', 'idx'], ['2163164:a2', 'rhs'], ['99:a1_i32', 'other']]) } };
  assert.deepEqual([...functionVarNames(app, 2163164n)], [['a1_i32', 'idx'], ['a2', 'rhs']]);
});

test('REG-SAVED-PROTOTYPE-READBACK: show only the current saved declaration, never inferred or generated code', () => {
  const dom = installFakeDom();
  try {
    const app = { notes:{ types:new Map([['0x1000','int f(int left, int right)'], ['8192','void g(void)'], ['12288:ret','float']]) } };
    const row = savedPrototypeNotice(app, 4096n);
    assert.equal(row.querySelector('code').textContent, 'int f(int left, int right)');
    assert.equal(row.classList.contains('ui-user-prototype'), true);
    assert.equal(savedPrototypeNotice(app, 8192n).querySelector('code').textContent, 'void g(void)');
    assert.equal(savedPrototypeNotice(app, 12288n), null);
    assert.equal(savedPrototypeNotice(app, 16384n), null);
  } finally { dom.restore(); }
});

test('pseudo-C view shows the user name for a display-only local, in the code and in Copy', () => {
  const dom = installFakeDom();
  try {
    const lines = [
      { kind: 'sig', indent: 0, text: 'unsigned int jump(unsigned int a1, int a2)' },
      { kind: 'ctrl', indent: 0, text: '{' },
      { kind: 'decl', indent: 1, text: 'int a1_i32 = a1;' },
      { kind: 'stmt', indent: 1, text: 'return a1_i32 + a2;' },
      { kind: 'ctrl', indent: 0, text: '}' },
    ];
    const query = { value: { pseudocode: lines.map((l) => '    '.repeat(l.indent) + l.text).join('\n'), lines } };
    const ac = new AbortController();
    const view = createDecompilerProvenanceView(query, {
      text: (ja) => ja,
      signal: ac.signal,
      userVarNames: () => new Map([['a1_i32', 'idx']]),
    });
    assert.match(view.code.textContent, /int idx = a1;/);
    assert.doesNotMatch(view.code.textContent, /a1_i32/);
    assert.match(view.getCompilableText(), /return idx \+ a2;/);
    ac.abort();
    view.destroy();
  } finally {
    dom.restore();
  }
});

test('display toggles move into the host menu as 「整形表示」 etc., without a second More menu', () => {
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
    const viewMenu = view.root.querySelector('.ui-view-menu');
    assert.equal(viewMenu.hidden, true, 'the 「その他 ▾」 menu is not shown when the host has one');
    // The prelude toggle is a toolbar button with a short label, not a row of its own.
    assert.equal(view.foldBar.parentNode, viewMenu.parentNode);
    assert.equal(view.foldBar.classList.contains('in-toolbar'), true);
    assert.equal(view.root.children.includes(view.foldBar), false);
    assert.equal(view.foldBar.textContent.trim(), '関数前の定義 1行');
    assert.equal(view.foldBar.querySelector('.ui-fold-arrow').getAttribute('aria-hidden'), 'true');
    // The accessible name is the visible label (no aria-label that differs);
    // the long wording stays in the tooltip.
    assert.equal(view.foldBar.getAttribute('aria-label'), null);
    assert.match(view.foldBar.title, /関数前の定義（1 行）を表示/);
    const items = view.viewMenuItems();
    const labels = items.map((it) => it.label.trim());
    assert.ok(labels.some((l) => /整形表示/.test(l)), labels.join(','));
    assert.ok(labels.every((l) => !/Clean View/.test(l)));
    assert.ok(labels.every((l) => !/関数前の定義/.test(l)), 'the prelude toggle stays on the fold bar only');
    const clean = items.find((it) => /整形表示/.test(it.label));
    // On/off is carried as `checked` (menu() shows ✓ and sets aria-checked).
    assert.equal(clean.checked, true);
    clean.action();
    assert.equal(view.viewMenuItems().find((it) => /整形表示/.test(it.label)).checked, false);
    ac.abort();
    view.destroy();
  } finally {
    dom.restore();
  }
});

function menuLabels(overlays) {
  const m = overlays.children.find((c) => c.classList.contains('menu'));
  return m ? m.children.filter((c) => c.getAttribute('role') === 'menuitem') : [];
}

function fakeAsmApp() {
  const calls = [];
  const app = {
    viewer: {
      rangeMode: false,
      rowData: () => ({ address: 0x1000n, mnemonic: 'bl', operands: '0x2000', bytes: '00 00 00 94' }),
      rowAddress: () => 0x1000n,
    },
    symbols: { nameAt: () => null, functionCount: 0 },
    bookmarks: { has: () => false },
    store: { get: () => null },
    notes: {},
    v6: {
      openSlicePanel: (t) => calls.push(['slice', t]),
      openManualRecoveryPopover: (t) => calls.push(['recover', t]),
    },
  };
  return { app, calls };
}

test('asm row menu: everyday actions first, grouped actions under 「その他…」', () => {
  const dom = installFakeDom();
  try {
    const { app, calls } = fakeAsmApp();
    instructionMenu(app, 3, 10, 10);
    const top = menuLabels(dom.overlays);
    const topText = top.map((b) => b.textContent);
    assert.ok(top.length <= 9, `first level has ${top.length} items: ${topText.join(' / ')}`);
    assert.ok(topText.some((t) => /疑似C/.test(t)));
    assert.ok(topText.some((t) => /参照元|相互参照/.test(t)));
    assert.ok(topText.some((t) => /名前を付ける/.test(t)));
    assert.ok(topText.some((t) => /コピー…/.test(t)));
    assert.equal(topText.at(-1), 'その他…');
    assert.ok(!topText.some((t) => /制御フロー図|フローを見る/.test(t)));
    top.at(-1).click();
    const more = menuLabels(dom.overlays).map((b) => b.textContent);
    assert.ok(more.length <= 4);
    menuLabels(dom.overlays).find(b => /編集…/.test(b.textContent)).click();
    more.push(...menuLabels(dom.overlays).map(b => b.textContent));
    instructionMenu(app, 3, 10, 10);
    menuLabels(dom.overlays).at(-1).click();
    menuLabels(dom.overlays).find(b => /コードを見る…/.test(b.textContent)).click();
    more.push(...menuLabels(dom.overlays).map(b => b.textContent));
    for (const want of [/制御フロー図|フローを見る/, /呼び出し図|呼び出しを見る/, /メモを書く/, /ここから実行/, /範囲選択/, /データの流れをたどる/, /手動で復元する/]) {
      assert.ok(more.some((t) => want.test(t)), `${want} is reachable: ${more.join(' / ')}`);
    }
    menuLabels(dom.overlays).find((b) => /データの流れをたどる/.test(b.textContent)).click();
    assert.deepEqual(calls[0], ['slice', { va: 0x1000n }]);
    instructionMenu(app, 3, 10, 10);
    menuLabels(dom.overlays).find((b) => /コピー…/.test(b.textContent)).click();
    const copy = menuLabels(dom.overlays).map((b) => b.textContent);
    assert.equal(copy.length, 3, copy.join(' / '));
    closeMenu();
  } finally {
    dom.restore();
  }
});

test('#10172: data rows preserve apparent key suffixes and only action rows show shortcuts', () => {
  for (const hoverNone of [true, false]) {
    const dom = installFakeDom({ hoverNone });
    try {
      for (const label of ['Stage (1)', 'Stage (2)', 'Note (A)']) {
        const row = tapRow(label, { onTap() {} });
        assert.equal(row.textContent, label);
        assert.equal(row.querySelector('.menu-key'), null);
      }
      const rename = tapRow('Rename', { shortcut: 'N', onTap() {} });
      assert.equal(rename.querySelector('.menu-key')?.textContent, hoverNone ? undefined : 'N');
    } finally {
      dom.restore();
    }
  }
});

test('#10172: section and history menu labels keep literal parenthesized suffixes', () => {
  for (const hoverNone of [true, false]) {
    const dom = installFakeDom({ hoverNone });
    try {
      const names = ['Section (1)', 'Section (2)', 'History (A)'];
      menu(names.map(label => ({ label, literalLabel: true, action() {} })), 10, 10);
      const rows = menuLabels(dom.overlays);
      assert.deepEqual(rows.map(row => row.textContent), names);
      assert.ok(rows.every(row => !row.querySelector('.menu-key')));
    } finally {
      closeMenu();
      dom.restore();
    }
  }
});

test('menus drop keyboard hints on screens without hover', () => {
  assert.equal(stripKeyHint('疑似Cを開く (Space)'), '疑似Cを開く');
  assert.equal(stripKeyHint('分岐: 常に通過しない（Shift+N）'), '分岐: 常に通過しない');
  assert.equal(stripKeyHint('メモを書く (;)'), 'メモを書く');
  // REG-WORDING-KEY-HINT: both kinds of parentheses are hints.
  assert.equal(stripKeyHint('分岐: 条件を反転する (Shift+I)'), '分岐: 条件を反転する');
  assert.equal(stripKeyHint('呼び出しをスキップ（nop）（Shift+N）'), '呼び出しをスキップ（nop）');
  assert.equal(stripKeyHint('差分を書き出し（.json）'), '差分を書き出し（.json）');
  const touch = installFakeDom({ hoverNone: true });
  try {
    const { app } = fakeAsmApp();
    instructionMenu(app, 3, 10, 10);
    const labels = menuLabels(touch.overlays).map((b) => b.textContent);
    assert.ok(labels.every((t) => !/[(（](?:Space|X|N|B)[)）]/.test(t)), labels.join(' / '));
    assert.ok(menuLabels(touch.overlays).every(b => !b.querySelector('.menu-key')));
    closeMenu();
  } finally {
    touch.restore();
  }
  const desk = installFakeDom({ hoverNone: false });
  try {
    const { app } = fakeAsmApp();
    instructionMenu(app, 3, 10, 10);
    const labels = menuLabels(desk.overlays).map((b) => b.textContent);
    assert.ok(labels.every((t) => !/[(（]Space[)）]/.test(t)));
    assert.ok(menuLabels(desk.overlays).some(b => b.querySelector('.menu-key')?.textContent === 'Space'), 'mouse users keep the shortcut hints');
    assert.ok(menuLabels(desk.overlays).every(b => !/[()（）]/.test(b.querySelector('.menu-key')?.textContent || '')), 'REG-WORDING-KEY-HINT: the key is shown without its parentheses');
    closeMenu();
  } finally {
    desk.restore();
  }
});

test('data slice and manual recovery are > commands', () => {
  const ids = (q) => COMMANDS.filter((c) => c.match.test(q)).map((c) => c.id);
  assert.deepEqual(ids('slice'), ['slice']);
  assert.deepEqual(ids('データの流れ'), ['slice']);
  assert.deepEqual(ids('recover'), ['recover']);
  assert.deepEqual(ids('手動復元'), ['recover']);
  const src = fs.readFileSync(new URL('../../js/ui/product-base.js', import.meta.url), 'utf8');
  assert.match(src, /case 'slice':[^\n]*openSlicePanel/);
  assert.match(src, /case 'recover':[^\n]*openManualRecoveryPopover/);
});

test('identifier and address inputs turn off iOS capitalisation and autocorrect', () => {
  const attrs = new Map();
  const input = { setAttribute: (k, v) => attrs.set(k, v) };
  plainTextInput(input, { enterKeyHint: 'go' });
  assert.equal(attrs.get('autocapitalize'), 'off');
  assert.equal(attrs.get('autocorrect'), 'off');
  assert.equal(attrs.get('spellcheck'), 'false');
  assert.equal(attrs.get('enterkeyhint'), 'go');
  const src = fs.readFileSync(new URL('../../js/ui/product-base.js', import.meta.url), 'utf8');
  for (const site of [/plainTextInput\(nameIn\)/, /plainTextInput\(search,/, /plainTextInput\(findInput,/, /plainTextInput\(input, \{ enterKeyHint: 'go' \}\)/]) {
    assert.match(src, site);
  }
  const prov = fs.readFileSync(new URL('../../js/ui/decompiler-provenance.js', import.meta.url), 'utf8');
  assert.match(prov, /classList\.add\('ui-addr-lookup'\);\n\s*plainTextInput\(input/);
});

test('解説 keeps one-line rows where the architecture has no notes', () => {
  const layout = (arch, size) => CodeViewer.prototype._notesLayoutFor.call({
    showNotes: true, region: {}, mode: 'asm', isVariableAsm: CodeViewer.prototype.isVariableAsm,
    fixedInstructionSize: () => size, architectureId: () => arch,
  });
  assert.equal(layout('arm64', 4), true);
  assert.equal(layout('x86_64', null), true);
  assert.equal(layout('unknown', null), false);
  assert.equal(layout('riscv64', null), false);
  // A viewer built before the file opened still assumes 4-byte rows; the
  // architecture alone must keep x86-64 compact.
  assert.equal(layout('x86_64', 4), false);
  // Opening a real region must re-evaluate the notes layout before sizing
  // and resetting the viewport. Exercise public behavior rather than
  // an obsolete internal calling convention.
  const dom = installFakeDom({ hoverNone: true });
  const savedStyle = globalThis.getComputedStyle;
  try {
    const root = document.documentElement;
    // Distinct metrics make stale notes geometry observable in the fixture.
    globalThis.getComputedStyle = () => ({
      getPropertyValue: key => key === '--line-h' ? (root.classList.contains('with-notes') ? '42px' : '28px') : '',
    });
    const viewport = new FakeElement('div');
    viewport.clientWidth = 820;
    viewport.clientHeight = 140;
    viewport.scrollTop = 0;
    const rows = new FakeElement('div');
    const viewer = new CodeViewer({ viewport, rows, backend: {} });
    try {
      viewer.setNotes(true);
      for (const [arch, notes, line, va] of [
        ['arm64', true, 42, 0x1000n],
        ['riscv64', false, 28, 0x2000n],
        ['x86_64', false, 28, 0x3000n],
        ['arm64', true, 42, 0x4000n],
      ]) {
        viewer.setRegion({ id: arch, vmAddr: va, size: 40n, disasm: true,
          capability: { architecture: arch, fixedInstructionSize: 4 } });
        assert.equal(root.classList.contains('with-notes'), notes, arch);
        assert.equal(viewer.rowH, line, arch);
        assert.equal(rows.style.height, String(line * 10) + 'px', arch);
        assert.equal(viewer.topAddress(), va, arch);
        assert.equal(viewer.rowAddress(1), va + 4n, arch);
        assert.equal(viewport.scrollTop, 0, arch);
        viewer.goToRow(2, 'top', 1);
        assert.ok(viewport.scrollTop > 0, arch);
      }
    } finally { viewer.dispose(); }
  } finally {
    if (savedStyle === undefined) delete globalThis.getComputedStyle;
    else globalThis.getComputedStyle = savedStyle;
    dom.restore();
  }
});

test('function "•••" menu carries the display toggles; touch CSS gives 44px targets and docks the AI button', () => {
  const src = fs.readFileSync(new URL('../../js/ui/product-base.js', import.meta.url), 'utf8');
  assert.match(src, /hostViewMenu: true/);
  assert.match(src, /viewMenuItems\?\.\(\)/);
  assert.match(src, /header: text\('表示', 'View'\)/);
  assert.match(src, /dockLauncherOnTouch\(nav\)/);
  assert.match(src, /getElementById\('mode-switch'\)[\s\S]*?addr-modes/);
  const css = fs.readFileSync(new URL('../../css/mobile.css', import.meta.url), 'utf8');
  const coarse = css.slice(css.indexOf('iPad / phone comfort'));
  for (const sel of ['.ui-toolbar-addr-chip', '.ui-prelude-fold-bar', '.ui-row-xrefs', '.addrbar .addr-cur', '.addrbar .addr-region', '.ui-decompile-notice-raw > summary']) {
    assert.ok(coarse.includes(sel), `${sel} gets a touch size`);
  }
  assert.match(coarse, /@media \(pointer: coarse\) and \(min-height: 521px\) \{[\s\S]*?\.ui-workspace-head \.ui-tab[\s\S]*?min-height: var\(--ui-touch\)/);
  assert.match(coarse, /\.ui-addr-lookup-go \{ white-space: nowrap;/);
  assert.match(coarse, /\.ai-launcher\.is-docked \{[\s\S]*?position: static;/);
  assert.match(coarse, /\.toolbar\.ui-modes-moved \{ display: none !important; \}/);
});

test('REG-PREAMBLE-LINES: toolbar counts folded lines, including multi-line declarations', () => {
  const dom = installFakeDom();
  try {
    const lines = [
      { kind: 'decl', indent: 0, text: 'typedef struct {' },
      { kind: 'decl', indent: 1, text: 'int value;' },
      { kind: 'decl', indent: 0, text: '} Value;' },
      { kind: 'sig', indent: 0, text: 'int f(void)' },
      { kind: 'ctrl', indent: 0, text: '{' },
      { kind: 'stmt', indent: 1, text: 'return 0;' },
      { kind: 'ctrl', indent: 0, text: '}' },
    ];
    for (const [preamble, label] of [[lines.slice(0, 3), '3 lines'], [[{ kind: 'decl', indent: 0, text: '#define FOO 1' }], '1 line']]) {
      const view = createDecompilerProvenanceView({ value: { lines: [...preamble, ...lines.slice(3)] } },
        { text: (_, en) => en, hostViewMenu: true, cleanView: false });
      assert.equal(view.foldBar.textContent.trim(), 'Preamble · ' + label);
      // At <=480px components.css hides .ui-fold-long. With the arrow hidden
      // from accessibility, the remaining visible text is also the button name.
      const compact = view.foldBar.childNodes
        .filter(n => !n.classList?.contains('ui-fold-long') && n.getAttribute?.('aria-hidden') !== 'true')
        .map(n => n.textContent).join('').trim();
      assert.equal(compact, 'Preamble · ' + label);
      assert.equal(view.foldBar.getAttribute('aria-label'), null);
      assert.ok(view.foldBar.title.includes('(' + label + ')'));
      view.foldBar.click();
      assert.ok(view.foldBar.title.includes('Hide preamble definitions'));
      assert.ok(view.getCompilableText().includes(preamble[0].text));
      view.destroy();
    }
  } finally {
    dom.restore();
  }
});

const { Backend, StaleRequestError } = await import('../../js/backend.js');
const ipad = { userAgent: 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15) AppleWebKit/605.1.15 Version/17.0 Safari/605.1.15', maxTouchPoints: 5 };

test('REG-IPAD-PRESSURE: a late chunk cannot replace a fresh request or repopulate a purged cache', async () => {
  const backend = new Backend({ navigator: ipad });
  const pending = [];
  backend.call = () => new Promise(resolve => pending.push(resolve));
  try {
    backend.request('code', 1, true);
    const direct = backend.fetchChunk('code', 2, false);
    await backend.cleanupMemory();
    backend.request('code', 1, true);
    const result = { bytes: new Uint8Array(4), rows: 1, mn: 'ret' };
    pending[0](result);
    pending[1](result);
    assert.equal((await direct).mn[0], 'ret', 'the direct caller still receives its data');
    assert.equal(backend.cache.size, 0);
    assert.equal(backend.inflight.size, 1);
    pending[2](result);
    await Promise.resolve();
    assert.equal(backend.cache.size, 1);
    assert.equal(backend.inflight.size, 0);
  } finally { backend.dispose(); }
});

test('REG-IPAD-BUDGET: desktop-mode iPad limits chunks and outstanding UI reads', () => {
  for (const [navigator, limit, concurrent] of [[ipad, 12, 2], [{ ...ipad, maxTouchPoints: 0 }, 64, 6]]) {
    const backend = new Backend({ navigator });
    let reads = 0;
    backend.call = () => { reads++; return new Promise(() => {}); };
    try {
      for (let i = 0; i < 20; i++) backend.request('code', i, true);
      assert.equal(backend.cache.limit, limit);
      assert.equal(reads, concurrent);
    } finally { backend.dispose(); }
  }
});

const { ipadMemoryProfile } = await import('../../js/ui/ipad-memory-profile.js');
const { graphPages } = await import('../../js/graphview.js');
const { LRU } = await import('../../js/lru.js');
const { installViewerDragReturnGuard } = await import('../../js/ui/viewer-gesture-guard.js');

test('REG-IPAD-BUDGET: both iPad identities share immutable limits without changing desktops', () => {
  const native = ipadMemoryProfile({ userAgent: 'Mozilla/5.0 (iPad; CPU OS 16_4 like Mac OS X) AppleWebKit/605.1.15' });
  assert.ok(Object.isFrozen(native));
  assert.equal(ipadMemoryProfile(ipad), native);
  assert.equal(ipadMemoryProfile({ ...ipad, maxTouchPoints: 1 }), null);
  assert.equal(ipadMemoryProfile({ userAgent: 'Windows AppleWebKit/605.1.15', maxTouchPoints: 10 }), null);
  assert.equal(ipadMemoryProfile(null), null);
  const cache = new LRU(200);
  for (let i = 0; i < 200; i++) cache.set(i, i);
  cache.get(0);
  cache.resize(native.pseudocode);
  assert.equal(cache.size, 24);
  assert.deepEqual([...cache.keys()].slice(-2), [199, 0]);
  assert.throws(() => cache.resize('4'), RangeError);
  assert.equal(cache.limit, 24);
  cache.resize(0);
  assert.equal(cache.size, 0);
});

test('REG-IPAD-GRAPH: page cuts keep all endpoints, loops, parallel links and isolated blocks', () => {
  const nodes = Array.from({ length: 200 }, (_, id) => ({ id }));
  const edges = Array.from({ length: 154 }, (_, from) => ({ from, to: from + 1 }));
  for (let i = 0; i < 300; i++) edges.push({ from: 154, to: i % 2 ? 154 : 0 });
  const pages = graphPages(nodes, edges, ipadMemoryProfile(ipad));
  assert.ok(pages.length > 3);
  assert.deepEqual(pages.flatMap(p => p.edges), edges);
  assert.deepEqual(new Set(pages.flatMap(p => p.nodes)), new Set(nodes));
  for (const page of pages) {
    assert.ok(page.nodes.length <= 64 && page.edges.length <= 128);
    const ids = new Set(page.nodes.map(n => n.id));
    assert.ok(page.edges.every(e => ids.has(e.from) && ids.has(e.to)));
  }
});

test('REG-IPAD-PAN: diagonal movement, momentum scroll and pinch cancel long press and activation', () => {
  const vp = new FakeElement('div');
  const target = { closest: () => ({ _row: 2 }) };
  let reset = 0;
  const viewer = { vp, _resetPointerGesture: () => { reset++; } };
  installViewerDragReturnGuard(viewer);
  const emit = (type, extra) => vp.dispatchEvent({ type, pointerId: 1, pointerType: 'touch', clientX: 1, clientY: 1, target, ...extra });
  for (const move of [
    () => emit('pointermove', { clientX: 9, clientY: 9 }),
    () => { vp.scrollTop = 42; emit('scroll'); vp.scrollTop = 0; },
    () => emit('pointerdown', { pointerId: 2, isPrimary: false }),
  ]) {
    reset = 0;
    emit('pointerdown');
    move();
    assert.ok(reset > 0, 'long-press timer cancelled before pointerup');
    let stopped = false;
    emit('pointerup', { stopImmediatePropagation() { stopped = true; } });
    assert.equal(stopped, true);
  }
  emit('pointerdown');
  emit('pointerup', { clientX: 5, clientY: 5, stopImmediatePropagation: () => assert.fail('tap blocked') });
  viewer.__disposeDragReturnGuard();
  assert.equal(vp.listeners.get('scroll').size, 0);
});

test('REG-IPAD-PRESSURE: hidden and pagehide coalesce, pageshow resumes, disposal releases listeners and file', async () => {
  const dom = installFakeDom();
  const doc = new FakeElement('document');
  const win = new FakeElement('window');
  globalThis.document = doc;
  globalThis.window = win;
  const backend = new Backend({ navigator: ipad });
  try {
    let released = 0, resumed = 0;
    backend.onMemoryPressure = () => { released++; };
    backend.onMemoryResume = () => { resumed++; };
    backend.file = new Blob(['binary']);
    backend.call = (_type, {len}) => Promise.resolve({ found: true, bytes: new Uint8Array(len) });
    for (let block = 0; block < 16; block++) await backend.readAt(block * 262144, 65536, false, { readAhead: true });
    assert.equal(backend._readAtAhead.entries.size, 12);
    assert.equal((await backend.readAt(3, 65536, false, { readAhead: true })).bytes.buffer.byteLength, 65536);
    const binary = new Uint8Array(1024 * 1024);
    const view = binary.subarray(4, 8);
    backend.call = () => Promise.resolve({ bytes: view, rows: 1 });
    const chunk = await backend.fetchChunk('code', 0, false);
    assert.equal(chunk.bytes.buffer.byteLength, 4);
    backend.call = () => Promise.resolve({ bytes: binary, rows: 1 });
    assert.equal((await backend.fetchChunk('code', 1, false)).bytes, binary, 'never duplicate a dedicated buffer');
    doc.hidden = true;
    doc.dispatchEvent({ type: 'visibilitychange' });
    win.dispatchEvent({ type: 'pagehide' });
    assert.equal(released, 1);
    assert.equal(backend._readAtAhead, null);
    backend.request('code', 2, true);
    assert.equal(backend.inflight.size, 0);
    assert.equal(backend.file.size, 6);
    doc.hidden = false;
    win.dispatchEvent({ type: 'pageshow' });
    doc.dispatchEvent({ type: 'visibilitychange' });
    assert.equal(resumed, 1);
    win.dispatchEvent({ type: 'pagehide' });
    assert.equal(released, 2);
    backend.dispose();
    assert.equal(backend.file, null);
    assert.equal(win.listeners.get('pagehide').size, 0);
    assert.equal(win.listeners.get('pageshow').size, 0);
    assert.equal(doc.listeners.get('visibilitychange').size, 0);
  } finally { backend.dispose(); dom.restore(); }
});

test('REG-IPAD-BUDGET: pooled row and note storage shrinks, viewer keeps its logical selection', () => {
  const dom = installFakeDom();
  const backend = new Backend({ navigator: ipad });
  const vp = new FakeElement('div');
  vp.clientHeight = 440;
  vp.clientWidth = 820;
  vp.scrollTop = 0;
  const rows = new FakeElement('div');
  const viewer = new CodeViewer({ viewport: vp, rows, backend });
  try {
    viewer.setRegion({ id: 'arm', vmAddr: 0x1000n, size: 102400n, disasm: true });
    viewer.select(2, false);
    assert.equal(viewer.instrumentation().maxPages, 4);
    assert.equal(viewer.instrumentation().maxInstructions, 8192);
    assert.equal(viewer.instrumentation().maxPrefetchPages, 0);
    viewer._ensurePool(180);
    viewer._ensurePool(18);
    assert.equal(rows.children.length, 18);
    const asm = { mn: [], ops: [] };
    viewer._noteFor = row => String(row);
    for (let idx = 0; idx < 300; idx++) viewer._cachedNoteFor(idx, 'arm64', BigInt(idx), 'ret', '', { asmEntry: asm, idx });
    assert.equal(asm._noteCache.rows.size, 128);
    viewer._asmBranchTargets({mn: [], ops: [], _branchTargets: new Set(Array.from({length: 20000}, (_, i) => String(i)))});
    assert.equal(viewer._regionBranchTargets.size, 16384);
    viewer.releaseTransientRows();
    assert.equal(rows.children.length, 0);
    assert.equal(viewer._regionBranchTargets.size, 0);
    assert.equal(viewer.selectedRow, 2);
  } finally { viewer.dispose(); backend.dispose(); dom.restore(); }
});

test('REG-IPAD-SHEETS: evicting a sheet removes its breadcrumbs and preserves the original focus target', async () => {
  const { Sheet, closeAllSheets } = await import('../../js/ui.js');
  const dom = installFakeDom();
  const saved = Object.getOwnPropertyDescriptor(globalThis, 'navigator');
  Object.defineProperty(globalThis, 'navigator', { configurable: true, value: ipad });
  const opener = new FakeElement('button');
  document.body.append(opener);
  let restored = false;
  opener.focus = () => { restored = true; };
  document.activeElement = opener;
  try {
    const sheets = [];
    for (let i = 0; i < 6; i++) {
      const sheet = new Sheet('History ' + i);
      const field = new FakeElement('input');
      sheet.body.append(field);
      document.activeElement = field;
      sheets.push(sheet);
    }
    assert.equal(dom.overlays.querySelectorAll('.sheet').length, 4);
    assert.equal(sheets[0].root.isConnected, false);
    assert.equal(sheets[2].returnFocus, opener);
    for (const sheet of sheets.slice(2)) assert.doesNotMatch(sheet.trail.textContent, /History [01]/);
    closeAllSheets();
    assert.ok(restored);
    assert.equal(dom.overlays.querySelectorAll('.sheet').length, 0);
  } finally {
    closeAllSheets();
    if (saved) Object.defineProperty(globalThis, 'navigator', saved);
    else delete globalThis.navigator;
    dom.restore();
  }
});

test('REG-IPAD-DECODE: first x86 decode interrupted by pagehide resumes at the pending address', async () => {
  const dom = installFakeDom();
  const oldWorker = globalThis.Worker;
  const win = globalThis.window = new FakeElement('window');
  const requests = [];
  globalThis.Worker = class {
    postMessage(msg) { if (msg.t !== 'cancel') requests.push({ worker: this, msg }); }
    terminate() { this.terminated = true; }
  };
  const backend = new Backend({ navigator: ipad });
  const vp = new FakeElement('div');
  Object.assign(vp, { clientHeight: 440, clientWidth: 820, scrollTop: 0 });
  const viewer = new CodeViewer({ viewport: vp, rows: new FakeElement('div'), backend });
  backend.onMemoryPressure = () => viewer.releaseTransientRows();
  backend.onMemoryResume = () => viewer.resumeTransientRows();
  backend.disassembleAt = (at, options) => backend._disassembleBytes(Uint8Array.of(0xc3), at, 'x86_64', backend.gen, options);
  const region = { id: 'text', vmAddr: 0x4000n, size: 1n, disasm: true,
    capability: { architecture: 'x86_64', fixedInstructionSize: null } };
  try {
    viewer.setRegion(region);
    assert.equal(requests.length, 1);
    win.dispatchEvent({ type: 'pagehide' });
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(requests[0].worker.terminated, true);
    assert.equal(viewer.variableError, null);
    assert.equal(requests.length, 1);
    win.dispatchEvent({ type: 'pageshow' });
    assert.equal(requests.length, 2);
    const { worker, msg } = requests[1];
    assert.equal(msg.address, region.vmAddr);
    worker.onmessage({ data: { id: msg.id, ok: true, instructions: [
      { address: msg.address, length: 1, bytes: [0xc3], mnemonic: 'ret' },
    ] } });
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(viewer.variableError, null);
    assert.equal(viewer.variablePending, false);
    assert.equal(viewer.variableRows.length, 1);
    assert.equal(viewer.variableRows[0].address, region.vmAddr);
    viewer.setRegion(region);
    win.dispatchEvent({ type: 'pagehide' });
    viewer.setRegion(null);
    win.dispatchEvent({ type: 'pageshow' });
    assert.equal(requests.length, 3, 'no stale retry after a region change');
  } finally {
    viewer.dispose();
    backend.dispose();
    if (oldWorker === undefined) delete globalThis.Worker;
    else globalThis.Worker = oldWorker;
    dom.restore();
  }
});

test('REG-IPAD-READ: an active range read survives pagehide without refilling either cache', async () => {
  const { RangeReader } = await import('../../js/bytesource/range-reader.js');
  const dom = installFakeDom();
  const win = globalThis.window = new FakeElement('window');
  const backend = new Backend({ navigator: ipad });
  const page = 65536;
  const delayed = Promise.withResolvers();
  const started = Promise.withResolvers();
  const reader = new RangeReader({
    size: 2 * page,
    async readRaw(offset, length) {
      if (offset) { started.resolve(); await delayed.promise; }
      return new Uint8Array(length).fill(offset ? 42 : 7);
    },
  });
  let purges = 0;
  backend.formatId = 'elf';
  backend.platformWorker = {
    postMessage(msg) {
      const reply = data => this.onmessage({ data: { id: msg.id, epoch: msg.epoch, ...data } });
      if (msg.t === 'cleanupMemory') {
        purges++;
        reader.clear();
        reply({ t: 'ok', result: reader.stats() });
      } else if (msg.t === 'readAt') {
        reader.read(Number(msg.addr), msg.len).then(
          bytes => reply({ t: 'ok', result: { found: true, bytes } }),
          error => reply({ t: 'err', error: error.message }),
        );
      }
    },
    terminate() {},
  };
  try {
    const read = at => backend.readAt(at, page, false, { readAhead: true });
    assert.equal((await read(0)).bytes[0], 7);
    assert.equal(reader.stats().cachedBytes, page);
    assert.equal(backend._readAtAhead.entries.size, 1);
    const first = read(page);
    const joined = read(page);
    await started.promise;
    win.dispatchEvent({ type: 'pagehide' });
    assert.equal(backend._readAtAhead, null);
    assert.equal(purges, 0);
    win.dispatchEvent({ type: 'pageshow' });
    delayed.resolve();
    for (const result of await Promise.all([first, joined])) assert.equal(result.bytes[0], 42);
    assert.equal(purges, 1);
    assert.equal(reader.stats().cachedBytes, 0);
    assert.equal(backend._readAtAhead, null);
    assert.equal(backend.pending.size, 0);
  } finally { delayed.resolve(); backend.dispose(); dom.restore(); }
});

async function openIpadElf(t, bytes) {
  const { makeElf64Fixture } = await import('../universal-binary.mjs');
  const { installNodeWorkerTransport, closeNodeWorkers } = await import('../../tools/validation/public-benchmark/node-worker.mjs');
  const dom = installFakeDom();
  globalThis.window = new FakeElement('window');
  const oldWorker = globalThis.Worker;
  installNodeWorkerTransport();
  const backend = new Backend({ navigator: ipad });
  t.after(async () => {
    backend.dispose();
    if (oldWorker === undefined) delete globalThis.Worker;
    else globalThis.Worker = oldWorker;
    dom.restore();
    await closeNodeWorkers();
  });
  const elf = makeElf64Fixture();
  bytes?.set(elf);
  await backend.open(new File([bytes ?? elf], 'ipad.elf'));
  assert.equal(backend.formatId, 'elf');
  return backend;
}

for (const mode of ['readAhead', 'chunk']) {
  test('REG-IPAD-TRANSFER: overlapping reads survive a whole cached page transfer via ' + mode, async t => {
    // The last page can be exactly one 4 KiB chunk at EOF.
    const length = mode === 'chunk' ? 4096 : 65536;
    const backend = await openIpadElf(t, new Uint8Array(65536 + length).fill(0x90));
    const addr = 0x500000n;
    await backend.registerRegions([{ id: 'aligned', vmAddr: addr, fileOffset: 65536n, size: BigInt(length) }]);
    const result = mode === 'chunk' ? await backend.fetchChunk('aligned', 0, false)
      : await backend.readAt(addr, length, false, { readAhead: true });
    assert.equal(result.bytes.length, length);
    assert.deepEqual((await backend.readAt(addr + 1n, 1, false)).bytes, Uint8Array.of(0x90));
  });
}

test('REG-IPAD-PURGE: changing slices after pagehide drains the old read and releases worker pages', async t => {
  const backend = await openIpadElf(t);
  assert.ok((await backend.memoryStats()).bytesCached > 0);
  const read = backend.readAt(0x401000n, 1, false);
  window.dispatchEvent({ type: 'pagehide' });
  window.dispatchEvent({ type: 'pageshow' });
  backend.advanceEpoch();
  await assert.rejects(read, StaleRequestError);
  assert.equal((await backend.memoryStats()).bytesCached, 0);
  assert.equal(backend.pending.size, 0);
});

test('REG-IPAD-PURGE: cleanup during an active read returns post-purge worker counters', async t => {
  const backend = await openIpadElf(t);
  const read = backend.readAt(0x401000n, 1, false);
  const cleanup = backend.cleanupMemory();
  assert.equal(cleanup.requestId, null);
  assert.equal(cleanup.cancel(), false);
  assert.equal((await read).bytes[0], 0x90);
  assert.equal((await cleanup)?.bytesCached, 0);
  assert.equal(backend.pending.size, 0);
});

test('REG-IPAD-PURGE: a second slice change reissues the in-flight purge for all waiters', async t => {
  const backend = await openIpadElf(t);
  const read = backend.readAt(0x401000n, 1, false);
  const cleanup = backend.cleanupMemory();
  assert.equal(backend.cleanupMemory(), cleanup);
  backend.advanceEpoch();
  assert.equal(backend._platformBusy(), false);
  assert.equal(backend.pending.size, 1);
  backend.advanceEpoch();
  await assert.rejects(read, StaleRequestError);
  assert.equal((await cleanup)?.bytesCached, 0);
  assert.equal(backend.pending.size, 0);
});

test('REG-IPAD-PURGE: reopening, retiring a worker and disposing settle deferred cleanup', async t => {
  const backend = await openIpadElf(t);
  for (const retire of [() => backend.open(backend.file), () => { backend.platformWorker = null; }, () => backend.dispose()]) {
    const read = assert.rejects(backend.readAt(0x401000n, 1, false));
    const cleanup = backend.cleanupMemory();
    await retire();
    await read;
    assert.equal(await cleanup, null);
    assert.equal(backend._platformPurgeDeferred, null);
    assert.equal(backend.pending.size, 0);
  }
});

test('REG-IPAD-FLOW: paginated selection uses the same block boundaries as Flow', async () => {
  const { graphPageForNode } = await import('../../js/graphview.js');
  const { nodeIndexForAddress } = await import('../../js/ui/view-sync.js');
  const nodes = Array.from({ length: 70 }, (_, id) => ({ id, addr: BigInt(id * 4), end: BigInt(id * 4 + 4) }));
  const edges = nodes.slice(1).map(({ id }) => ({ from: id - 1, to: id }));
  const pages = graphPages(nodes, edges, ipadMemoryProfile(ipad));
  const page = addr => graphPageForNode(pages, nodes[nodeIndexForAddress(nodes, addr)]?.id);
  assert.equal(page(0n), 0);
  assert.equal(page(255n), 0);
  assert.equal(page(256n), 1);
  assert.equal(page(279n), 1);
  assert.equal(page(280n), 0);
});

test('REG-IPAD-SHEETS: focus returns inside the parent even if its parked field became disabled', async () => {
  const { Sheet, closeAllSheets } = await import('../../js/ui.js');
  const dom = installFakeDom();
  const frames = [];
  globalThis.requestAnimationFrame = fn => frames.push(fn);
  const flush = () => frames.splice(0).forEach(fn => fn());
  try {
    const parent = new Sheet('Parent');
    parent.root.ownerDocument = document;
    parent.root.focus = () => { document.activeElement = parent.root; };
    const field = new FakeElement('input');
    field.focus = () => { if (!field.disabled) document.activeElement = field; };
    parent.body.append(field);
    flush();
    for (const disabled of [false, true]) {
      field.focus();
      const child = new Sheet('Child');
      document.activeElement = document.body;
      flush();
      field.disabled = disabled;
      child.back();
      flush();
      assert.equal(document.activeElement, disabled ? parent.root : field);
    }
  } finally { closeAllSheets(); dom.restore(); }
});

test('REG-RENAME-LEX: a multi-line note cannot be renamed or block a real rename', () => {
  const names = new Map([['v1','score']]);
  const input = ['int v1; /* start', 'v1 and score', '*/ v1 += p->v1 + data.v1;', 'puts("// v1"); // v1'];
  const expected = ['int score; /* start', 'v1 and score', '*/ score += p->v1 + data.v1;', 'puts("// v1"); // v1'];
  assert.equal(applyUserVarNames(input.join('\n'), names), expected.join('\n'));
  const rows = input.map((text, row) => ({ text, row }));
  const renamed = applyUserVarNames(rows, names);
  assert.deepEqual(renamed, expected.map((text, row) => ({ text, row })));
  assert.equal(renamed[1], rows[1]);
  assert.deepEqual(applyUserVarNames(['/*', 'v1', '*/ return v1;'], names), ['/*', 'v1', '*/ return score;']);
});

test('REG-RENAME-LEX: multiline code still contains identifiers after // and disallows keyword aliases', async () => {
  const { codeTextHasIdentifier, isPseudocodeVarName } = await import('../../js/ui/decompiler-provenance.js');
  assert.equal(codeTextHasIdentifier('// comment\nreturn v1;', 'v1'), true);
  assert.equal(codeTextHasIdentifier('/*\nv1\n*/', 'v1'), false);
  for (const keyword of ['_Atomic', 'static_assert', 'delete']) {
    assert.equal(isPseudocodeVarName(keyword), false);
    assert.equal(isPseudocodeVarName(keyword + '_count'), true);
  }
});

test('REG-RENAME-LEX: the mounted view ignores candidate names inside block comments', async () => {
  const { codeElementHasIdentifier } = await import('../../js/ui/decompiler-provenance.js');
  const dom = installFakeDom();
  try {
    const lines = ['int f(int v1)', '{', '/* note', 'score', '*/ return v1;', '}'].map((text, i) =>
      ({ text, kind:i === 0 ? 'sig' : 'stmt', indent:0 }));
    const view = createDecompilerProvenanceView({ value:{ lines, pseudocode:lines.map(line => line.text).join('\n') } });
    try {
      assert.equal(codeElementHasIdentifier(view.code, 'v1'), true);
      assert.equal(codeElementHasIdentifier(view.code, 'score'), false);
    } finally { view.destroy(); }
  } finally { dom.restore(); }
});

test('REG-LEX-BINDINGS: only local uses change across scopes, selectors, Unicode and spliced comments', async () => {
  const { codeTextHasIdentifier } = await import('../../js/ui/decompiler-provenance.js');
  const untouched = ['v1::item; v1 ::item; obj::v1;', '[p v1:arg]; [p v1];', 'v1é; βv1; v1\u0301;', '// note\\', 'v1; // still a note'];
  const input = [...untouched, '[p v1:v1]; [p set:v1 v1:v1]; return v1;'];
  const expected = [...untouched, '[p v1:score]; [p set:score v1:score]; return score;'];
  assert.deepEqual(applyUserVarNames(input, new Map([['v1','score']])), expected);
  assert.equal(codeTextHasIdentifier(untouched.join('\n'), 'v1'), false);
  assert.equal(codeTextHasIdentifier(input.join('\n'), 'v1'), true);
});

test('REG-LOGICAL-RENAME: qualifiers, multiline selectors and spliced literals keep original source spans', async () => {
  const { codeTextHasIdentifier } = await import('../../js/ui/decompiler-provenance.js');
  const unchanged = ['v1 /* c */ ::item;', 'v1 /*', 'comment */ ::item;', '[p', 'v1:arg];', 'puts("x\\', 'v1");'];
  assert.equal(codeTextHasIdentifier(unchanged.join('\n'), 'v1'), false);
  const input = [...unchanged, '[p', 'v1:v1];', 'return v1;'];
  const expected = [...unchanged, '[p', 'v1:score];', 'return score;'];
  assert.equal(codeTextHasIdentifier(input.join('\n'), 'v1'), true);
  const names = new Map([['v1','score']]);
  assert.equal(applyUserVarNames(input.join('\n'), names), expected.join('\n'));
  const records = input.map((text, row) => ({text,row}));
  const out = applyUserVarNames(records, names);
  assert.deepEqual(out, expected.map((text,row) => ({text,row})));
  assert.equal(out[0], records[0]);
});

test('REG-QUOTED-SELECTOR: quoted arguments keep selectors out of rename and clash detection', async () => {
  const { codeTextHasIdentifier } = await import('../../js/ui/decompiler-provenance.js');
  for (const arg of ['"literal"', "'x'", '"score"', '""']) {
    for (const selector of ['v1','score']) {
      const send = '[p ' + selector + ':' + arg + '];';
      assert.equal(codeTextHasIdentifier(send, selector), false, send);
      assert.equal(applyUserVarNames(send + ' v1;', new Map([['v1','score']])), send + ' score;');
    }
  }
});

test('REG-SPLIT-IDENT: v and 1 joined by a splice and a later v1 stay unchanged together', () => {
  const rows = ['v\\','1;', 'return v1;'];
  assert.deepEqual(applyUserVarNames(rows, new Map([['v1','score']])), rows);
  const src = fs.readFileSync(new URL('../../js/ui/decompiler-provenance.js', import.meta.url), 'utf8');
  const at = src.indexOf('split.has(from)');
  assert.match(src.slice(at - 300, at), /REG-SPLIT-IDENT[^]*ipad-comfort\.test\.mjs[^]*v1/);
});

for (const direction of ['undo','redo','rejected redo']) test('REG-SAME-VAR: Save during '+direction+' records the committed name', async () => {
  const {App} = await import('../../js/app.js');
  const {NoteStore} = await import('../../js/names.js');
  const {showVarRename} = await import('../../js/ui/product-base.js');
  const dom = installFakeDom();
  let sheet;
  try {
    const write = Promise.withResolvers();
    let blocked = false,stored;
    const notes = new NoteStore('same-variable',[],{enableSync:false,idb:{
      async putDelta(_id,_kind,_key,value) {
        if (blocked) await write.promise;
        stored = value;
        return {revision:1};
      },
    }});
    const app = Object.assign(Object.create(App.prototype),{notes,_undoStack:[],_redoStack:[],_undoLimit:20,updateChrome() {}});
    notes.setVarName(4096n,'a1','fixed');
    await notes.flush();
    app.recordUndo({type:'var',addr:4096n,varKey:'a1',before:'initial',after:'fixed'});
    if (direction !== 'undo') assert.equal(await app.undoEdit(),true);
    const before = stored;
    blocked = true;
    const result = direction === 'undo' ? app.undoEdit() : app.redoEdit();
    await Promise.resolve();
    sheet = showVarRename(app,4096n,'a1');
    sheet.body.querySelector('input').value = 'latest';
    sheet.body.querySelector('.strong').click();
    const during = notes.varName(4096n,'a1');
    blocked = false;
    if (direction === 'rejected redo') write.reject(new Error('failed'));
    else write.resolve();
    assert.equal(await result,direction !== 'rejected redo');
    await new Promise(resolve=>setImmediate(resolve));
    await notes.flush();
    assert.equal(during,before);
    assert.equal(stored,'latest');
    assert.equal(notes.varName(4096n,'a1'),'latest');
    assert.equal(app.canRedoEdit(),false);
    const committed = direction === 'redo' ? 'fixed' : 'initial';
    assert.equal(app._undoStack.at(-1).before,committed);
    assert.equal(app._undoStack.at(-1).after,'latest');
    assert.equal(await app.undoEdit(),true);
    assert.equal(stored,committed);
    assert.equal(notes.varName(4096n,'a1'),committed);
  } finally { sheet?.destroyChain(); dom.restore(); }
});
