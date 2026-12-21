// Light pseudo-C view: the preamble before the function signature (data
// blobs, #define, extern) is folded as a whole and costs one text node per
// line until the reader unfolds it; the code route drops the hidden screen
// DOM; on touch, names are not text-selectable so a long press opens their
// menu instead of iOS word selection.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import test from 'node:test';

class FakeNode {
  constructor(nodeType) { this.nodeType = nodeType; this.parentNode = null; this.childNodes = []; }
  get children() { return this.childNodes.filter((n) => n.nodeType === 1); }
  get textContent() { return this.childNodes.map((n) => n.textContent).join(''); }
  contains(target) { for (let cur = target; cur; cur = cur.parentNode) if (cur === this) return true; return false; }
  append(...nodes) {
    for (const item of nodes) {
      if (item == null) continue;
      if (typeof item === 'string') { const tn = new FakeText(item); tn.parentNode = this; this.childNodes.push(tn); continue; }
      if (item.nodeType === 11) { for (const c of item.childNodes.splice(0)) { c.parentNode = this; this.childNodes.push(c); } continue; }
      if (item.parentNode) item.remove();
      item.parentNode = this;
      this.childNodes.push(item);
    }
  }
  prepend(...nodes) { const keep = this.childNodes.splice(0); this.append(...nodes); for (const c of keep) { c.parentNode = this; this.childNodes.push(c); } }
  replaceChildren(...nodes) { for (const c of this.childNodes) c.parentNode = null; this.childNodes = []; this.append(...nodes); }
  remove() { if (!this.parentNode) return; const s = this.parentNode.childNodes; s.splice(s.indexOf(this), 1); this.parentNode = null; }
}
class FakeText extends FakeNode {
  constructor(t) { super(3); this.data = String(t); }
  get textContent() { return this.data; }
}
class FakeFragment extends FakeNode { constructor() { super(11); } }
class FakeElement extends FakeNode {
  constructor(tag) {
    super(1);
    this.tagName = String(tag).toUpperCase();
    this.cls = new Set();
    const set = this.cls;
    this.classList = {
      add: (...n) => n.forEach((x) => set.add(x)),
      remove: (...n) => n.forEach((x) => set.delete(x)),
      contains: (n) => set.has(n),
      toggle: (n, f) => { const on = f === undefined ? !set.has(n) : !!f; if (on) set.add(n); else set.delete(n); return on; },
    };
    this.attrs = new Map(); this.listeners = new Map(); this.style = {}; this.dataset = {};
    this.hidden = false; this.tabIndex = -1; this.title = ''; this.value = ''; this.disabled = false;
  }
  get className() { return [...this.cls].join(' '); }
  set className(v) { this.cls.clear(); String(v || '').split(/\s+/).filter(Boolean).forEach((x) => this.cls.add(x)); }
  get textContent() { return super.textContent; }
  set textContent(v) { this.replaceChildren(); if (v !== '' && v != null) this.append(String(v)); }
  setAttribute(k, v) { this.attrs.set(k, String(v)); }
  getAttribute(k) { return this.attrs.has(k) ? this.attrs.get(k) : null; }
  removeAttribute(k) { this.attrs.delete(k); }
  addEventListener(type, fn) { if (!this.listeners.has(type)) this.listeners.set(type, new Set()); this.listeners.get(type).add(fn); }
  removeEventListener(type, fn) { this.listeners.get(type)?.delete(fn); }
  dispatchEvent(ev) {
    const event = { target: this, currentTarget: this, defaultPrevented: false, preventDefault() { this.defaultPrevented = true; }, stopPropagation() {}, ...ev };
    for (const fn of [...(this.listeners.get(event.type) || [])]) fn(event);
    return !event.defaultPrevented;
  }
  click() { this.dispatchEvent({ type: 'click' }); }
  matches(sel) {
    if (sel === '[data-tok]') return this.attrs.has('data-tok');
    if (sel.startsWith('.')) return sel.slice(1).split('.').every((c) => this.cls.has(c));
    return this.tagName === sel.toUpperCase();
  }
  closest(sel) { for (let cur = this; cur && cur.nodeType === 1; cur = cur.parentNode) if (cur.matches(sel)) return cur; return null; }
  querySelectorAll(sel) {
    const out = [];
    const walk = (node) => { for (const ch of node.children) { if (ch.matches(sel)) out.push(ch); walk(ch); } };
    walk(this);
    return out;
  }
  querySelector(sel) { return this.querySelectorAll(sel)[0] || null; }
}

function installFakeDom() {
  const prev = globalThis.document;
  globalThis.document = {
    body: new FakeElement('body'),
    documentElement: new FakeElement('html'),
    createElement: (tag) => new FakeElement(tag),
    createTextNode: (t) => new FakeText(t),
    createDocumentFragment: () => new FakeFragment(),
    addEventListener() {},
    removeEventListener() {},
    querySelector: () => null,
  };
  return () => { globalThis.document = prev; };
}

const { createDecompilerProvenanceView, preludeLength, findSignatureLineIndex } = await import('../../js/ui/decompiler-provenance.js');

// Shape of the real output for `jump` in t2-arm64-O2.elf: an aligned data
// blob, a #define into it and an extern, all before the signature.
const PRELUDE = [
  { kind: 'decl', indent: 0, text: '#include <stdint.h>' },
  { kind: 'decl', indent: 0, text: '_Alignas(16) static const uint8_t __hex_unk_ro_200179[20] = {' },
  { kind: 'decl', indent: 1, text: '0x00, 0x00, 0x6e, 0x69, 0x6e, 0x65, 0x00, 0x7a,' },
  { kind: 'decl', indent: 1, text: '0x65, 0x72, 0x6f, 0x00, 0x74, 0x68, 0x72, 0x65,' },
  { kind: 'decl', indent: 1, text: '0x09, 0x00, 0x00, 0x00' },
  { kind: 'decl', indent: 0, text: '};' },
  { kind: 'decl', indent: 0, text: '#define unk_200179 (__hex_unk_ro_200179 + 9)' },
  { kind: 'decl', indent: 0, text: 'extern uint64_t my_puts();' },
];
const BODY = [
  { kind: 'sig', indent: 0, text: 'unsigned int jump(unsigned int a1)' },
  { kind: 'ctrl', indent: 0, text: '{' },
  { kind: 'stmt', indent: 1, text: 'my_puts(unk_200179);' },
  { kind: 'stmt', indent: 1, text: 'return a1;' },
  { kind: 'ctrl', indent: 0, text: '}' },
];
const LINES = [...PRELUDE, ...BODY];
const lineText = (l) => (l.kind === 'blank' ? '' : '    '.repeat(l.indent) + l.text);
const FULL_TEXT = LINES.map(lineText).join('\n');

test('preludeLength counts every line before the signature, including an _Alignas data blob, #define and extern', () => {
  assert.equal(preludeLength(LINES), PRELUDE.length);
  const strLines = LINES.map(lineText);
  assert.equal(findSignatureLineIndex(strLines), PRELUDE.length);
  assert.equal(preludeLength(strLines), PRELUDE.length);
  // A plain global with a multi-line initializer is a data block too.
  const plain = ['uint8_t unk_1[3] = {', '    1, 2, 3', '};', 'int f(void)', '{', '}'];
  assert.equal(findSignatureLineIndex(plain), 3);
  assert.equal(preludeLength(plain), 3);
});

test('folded preamble is one text node per line, gets tokens and links only when unfolded, text unchanged', () => {
  const restore = installFakeDom();
  try {
    const opened = [];
    const view = createDecompilerProvenanceView({ value: { pseudocode: FULL_TEXT, lines: LINES } }, {
      text: (ja) => ja,
      cleanView: false,
      idaStyle: false,
      lineNotes: false,
      resolveCallee: (name) => (name === 'my_puts' ? 0x1000n : null),
      onOpenCallee: (addr) => opened.push(addr),
    });
    assert.match(view.foldBar.textContent, new RegExp(`関数前の定義（${PRELUDE.length} 行）を表示`));
    assert.equal(view.code.classList.contains('show-prelude'), false);
    const rows = view.code.querySelectorAll('.ui-pseudocode-line');
    assert.equal(rows.length, LINES.length);
    const prelude = rows.filter((r) => r.classList.contains('prelude'));
    assert.equal(prelude.length, PRELUDE.length);
    for (const row of prelude) {
      assert.equal(row.children.length, 0, `folded row should hold plain text only: ${row.textContent}`);
      assert.ok(row.childNodes.length <= 1);
    }
    // No hidden duplicate links or tokens in the folded part.
    assert.equal(prelude.some((r) => r.querySelectorAll('[data-tok]').length), false);
    // The body still has its callee link.
    const bodyLinks = view.code.querySelectorAll('.tok-fn-link');
    assert.equal(bodyLinks.length, 1);
    const before = view.code.textContent;
    assert.equal(before, FULL_TEXT);
    assert.equal(view.getCompilableText(), FULL_TEXT);

    view.foldBar.click();
    assert.equal(view.code.classList.contains('show-prelude'), true);
    for (const row of prelude) {
      if (row.textContent.trim()) assert.ok(row.children.length > 0, `unfolded row is highlighted: ${row.textContent}`);
    }
    assert.ok(prelude[2].querySelectorAll('.tok-num').length >= 8);
    assert.equal(prelude[PRELUDE.length - 1].querySelectorAll('.tok-fn-link').length, 1);
    assert.equal(view.code.textContent, before, 'unfolding keeps the text byte-identical');
    assert.equal(view.getCompilableText(), FULL_TEXT);
  } finally {
    restore();
  }
});

test('a long folded data blob is coloured in slices after unfolding and ends identical', async () => {
  const restore = installFakeDom();
  try {
    const blob = Array.from({ length: 450 }, (_, i) => ({ kind: 'decl', indent: 1, text: `0x${(i & 0xff).toString(16).padStart(2, '0')}, 0x01, 0x02, 0x03,` }));
    const lines = [
      { kind: 'decl', indent: 0, text: '_Alignas(16) static const uint8_t unk_200000[1800] = {' },
      ...blob,
      { kind: 'decl', indent: 0, text: '};' },
      ...BODY,
    ];
    const full = lines.map(lineText).join('\n');
    const view = createDecompilerProvenanceView({ value: { pseudocode: full, lines } }, { text: (ja) => ja, cleanView: false, idaStyle: false, lineNotes: false });
    assert.match(view.foldBar.textContent, /関数前の定義（452 行）を表示/);
    const prelude = view.code.querySelectorAll('.ui-pseudocode-line').filter((r) => r.classList.contains('prelude'));
    assert.equal(prelude.length, 452);
    assert.equal(prelude.reduce((n, r) => n + r.children.length, 0), 0);
    view.foldBar.click();
    // The first slice is coloured at once; the rest follows without blocking the tap.
    assert.ok(prelude[0].children.length > 0);
    assert.equal(prelude[451].children.length, 0);
    for (let i = 0; i < 10 && prelude[451].children.length === 0; i++) await new Promise((r) => setTimeout(r, 0));
    assert.ok(prelude.every((r) => r.children.length > 0), 'every preamble row is highlighted in the end');
    assert.equal(view.code.textContent, full);
  } finally {
    restore();
  }
});

test('code route releases the hidden screen DOM instead of keeping it mounted', () => {
  const src = fs.readFileSync(new URL('../../js/ui/product-base.js', import.meta.url), 'utf8');
  const codeBranch = src.slice(src.indexOf("if (route.route.id === 'code') {"), src.indexOf('return codeViewState(app);'));
  assert.ok(codeBranch.length > 0);
  assert.match(codeBranch, /routeHost\.hidden = true;[\s\S]*routeHost\.replaceChildren\(\);\s*$/);
});

test('touch: pseudo-C names are not text-selectable and the long-press menu can copy the line', () => {
  const css = fs.readFileSync(new URL('../../css/components.css', import.meta.url), 'utf8');
  const coarse = css.match(/@media \(pointer: coarse\) \{\s*\.product-ui-ready \.ui-pseudocode \[data-tok\][\s\S]*?\n\}/);
  assert.ok(coarse, 'a (pointer: coarse) block for pseudo-C tokens');
  assert.match(coarse[0], /-webkit-user-select:\s*none/);
  assert.match(coarse[0], /\buser-select:\s*none/);
  assert.match(coarse[0], /\.tok-addr-link/);
  assert.match(coarse[0], /\.tok-str-link/);
  assert.match(coarse[0], /\.ui-pseudocode \{ touch-action: manipulation; \}/);
  const src = fs.readFileSync(new URL('../../js/ui/product-base.js', import.meta.url), 'utf8');
  assert.match(src, /const touchLineCopyItems = \(event\) => \{\s*if \(!event\?\.touchLongPress\) return \[\];/);
  assert.equal((src.match(/\.\.\.touchLineCopyItems\(event\),/g) || []).length, 4, 'every token menu offers Copy this line on touch');
});

test('fallback pseudo-C renderer also keeps the folded preamble as plain text until unfolded', () => {
  const src = fs.readFileSync(new URL('../../js/ui/product-base.js', import.meta.url), 'utf8');
  assert.match(src, /if \(index < prelude && !fallbackPreludeShown && !isSig\) \{[\s\S]{0,200}plainFallbackPrelude\.push\(/);
  assert.match(src, /if \(fallbackPreludeShown\) upgradeFallbackPrelude\(\);/);
  assert.match(src, /const upgradeFallbackPrelude = \(\) => \{[\s\S]{0,300}appendHighlighted\(row, lineText, \{ \.\.\.calleeOpts, isSig: false \}\);[\s\S]{0,120}tokHl\?\.refresh\?\.\(\);/);
});
