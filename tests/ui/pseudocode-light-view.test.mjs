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
  insertBefore(node, ref) {
    if (ref == null) { this.append(node); return node; }
    const items = node.nodeType === 11 ? node.childNodes.splice(0) : [node];
    for (const item of items) { if (item.parentNode) item.remove(); item.parentNode = this; }
    this.childNodes.splice(this.childNodes.indexOf(ref), 0, ...items);
    return node;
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

function installFakeDom({ insertBefore = true } = {}) {
  const prev = globalThis.document;
  const prevInsert = FakeNode.prototype.insertBefore;
  if (!insertBefore) FakeNode.prototype.insertBefore = undefined;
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
  return () => { globalThis.document = prev; FakeNode.prototype.insertBefore = prevInsert; };
}
const settle = async (done, max = 200) => {
  for (let i = 0; i < max && !done(); i++) await new Promise((r) => setTimeout(r, 0));
};
const serialize = (node) => (node.nodeType === 3 ? JSON.stringify(node.data)
  : `<${node.tagName}.${node.className}>${node.childNodes.map(serialize).join('')}</>`);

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

test('REG-LIGHTNINGCSS-STYLE: string refreshes keep a budgeted view out of the style pass', () => {
  const restore = installFakeDom();
  try {
    const lines = [
      { kind:'sig', indent:0, text:'void f(void)' }, { kind:'stmt', indent:0, text:'{' },
      { kind:'stmt', indent:1, text:'puts(&global_1027620F0);' }, { kind:'stmt', indent:0, text:'}' },
    ];
    const pseudocode = lines.map(lineText).join('\n');
    for (const idaStyle of [true, false]) {
      const view = createDecompilerProvenanceView({ value:{ pseudocode, lines } }, { idaStyle, lineNotes:false });
      let lookups = 0;
      for (const literal of ['first', 'refreshed']) {
        view.setStringAt(() => { lookups++; return literal; });
        if (idaStyle) assert.ok(view.code.textContent.includes(literal));
        else assert.equal(view.code.textContent, pseudocode);
        assert.equal(view.getCompilableText(), pseudocode);
      }
      assert.equal(lookups > 0, idaStyle);
      view.destroy();
    }
  } finally { restore(); }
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

test('#10108: goal matches include later preamble and body rows, even when jumping before they arrive', async () => {
  const restore = installFakeDom();
  try {
    const { findGoalHighlightLines } = await import('../../js/ui/function-analysis-presentation.js');
    const pre = Array.from({ length: 2100 }, (_, i) => ({
      kind: 'decl', indent: 0, text: i === 2040 ? 'static const char *hint = "target_value";' : `extern int item_${i};`,
    }));
    const body = Array.from({ length: 210 }, () => ({ kind: 'stmt', indent: 1, text: 'work();' }));
    body[200].text = 'log("target_value");';
    const lines = [...pre, ...BODY.slice(0, 2), ...body, ...BODY.slice(2)];
    const hits = [];
    const scrolled = [];
    let jump;
    const view = createDecompilerProvenanceView({ value: { pseudocode: lines.map(lineText).join('\n'), lines } }, {
      cleanView: false, idaStyle: false, lineNotes: false, functionComment: 'not part of the search',
      prepareLineHighlights(texts, jumpToFirst) {
        jump = jumpToFirst;
        const indices = findGoalHighlightLines(texts, { strings: ['target_value'] });
        assert.deepEqual(indices, [2040, 2302]);
        return { indices, apply(row, index) {
          hits.push(index);
          row.classList.add('hex-goal-highlight');
          row.scrollIntoView = () => scrolled.push([index, view.code.contains(row)]);
        } };
      },
    });
    assert.equal(typeof jump, 'function');
    assert.deepEqual(hits, [], 'first paint stays bounded');
    jump();
    assert.equal(view.code.classList.contains('show-prelude'), true);
    await settle(() => hits.length === 2 && scrolled.length === 1);
    assert.deepEqual(hits.sort((a, b) => a - b), [2040, 2302]);
    assert.deepEqual(scrolled, [[2040, true]], 'jump waits for the first match in source order');
    assert.equal(view.code.querySelectorAll('.hex-goal-highlight').length, 2);
    jump();
    assert.deepEqual(scrolled, [[2040, true], [2040, true]]);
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
    // The hidden preamble rows arrive after the first paint (see the test below).
    const preludeRows = () => view.code.querySelectorAll('.ui-pseudocode-line').filter((r) => r.classList.contains('prelude'));
    await settle(() => preludeRows().length === 452);
    const prelude = preludeRows();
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

test('a huge folded preamble is not built before the first paint; it follows in plain slices, same text and order', async () => {
  const blob = Array.from({ length: 20000 }, (_, i) => ({ kind: 'decl', indent: 1, text: `0x${(i & 0xff).toString(16).padStart(2, '0')}, 0x01, 0x02, 0x03,` }));
  const lines = [
    { kind: 'decl', indent: 0, text: '/* data */ _Alignas(16) static const uint8_t unk_200000[80000] = {' },
    ...blob,
    { kind: 'decl', indent: 0, text: '};' },
    ...PRELUDE.slice(6),
    ...BODY,
  ];
  const full = lines.map(lineText).join('\n');
  const preludeCount = 20002 + PRELUDE.slice(6).length;
  const opts = { text: (ja) => ja, cleanView: false, idaStyle: false, lineNotes: false, resolveCallee: (name) => (name === 'my_puts' ? 0x1000n : null), onOpenCallee: () => {} };
  const render = async ({ insertBefore }) => {
    const restore = installFakeDom({ insertBefore });
    try {
      const view = createDecompilerProvenanceView({ value: { pseudocode: full, lines } }, opts);
      const first = view.code.querySelectorAll('.ui-pseudocode-line');
      const firstText = view.getCompilableText();
      await settle(() => view.code.querySelectorAll('.ui-pseudocode-line').length === lines.length);
      return { view, first, firstText, restore };
    } catch (error) { restore(); throw error; }
  };
  const deferred = await render({ insertBefore: true });
  try {
    // First paint: the body only (with its links), no preamble rows yet.
    assert.ok(deferred.first.length <= 160, `first paint has ${deferred.first.length} rows`);
    assert.equal(deferred.first.filter((r) => r.classList.contains('prelude')).length, 0);
    assert.ok(deferred.first.some((r) => r.classList.contains('is-sig')));
    assert.equal(deferred.firstText, full, 'Copy/export is whole from the start');
    // Settled: every row, in document order, text byte-identical, preamble plain.
    const rows = deferred.view.code.querySelectorAll('.ui-pseudocode-line');
    assert.equal(rows.length, lines.length);
    assert.equal(rows.filter((r) => r.classList.contains('prelude')).length, preludeCount);
    assert.ok(rows.slice(0, preludeCount).every((r) => r.classList.contains('prelude') && r.children.length === 0));
    assert.equal(deferred.view.code.textContent, full);
    assert.equal(deferred.view.code.childNodes.filter((n) => n.nodeType === 3).length, 0, 'no placeholder left behind');
  } finally {
    deferred.restore();
  }
  // Same DOM as the one-pass render (body colouring included).
  const eager = await render({ insertBefore: false });
  try {
    assert.equal(eager.first.length, lines.length, 'a DOM without insertBefore keeps the one-pass render');
    assert.equal(serialize(deferred.view.code), serialize(eager.view.code));
  } finally {
    eager.restore();
  }
});

test('unfolding a huge preamble before its rows have all arrived colours every row in the end', async () => {
  const restore = installFakeDom();
  try {
    const blob = Array.from({ length: 5000 }, (_, i) => ({ kind: 'decl', indent: 1, text: `0x${(i & 0xff).toString(16).padStart(2, '0')}, 0x01,` }));
    const lines = [{ kind: 'decl', indent: 0, text: 'static const uint8_t unk_1[10000] = {' }, ...blob, { kind: 'decl', indent: 0, text: '};' }, ...BODY];
    const full = lines.map(lineText).join('\n');
    const view = createDecompilerProvenanceView({ value: { pseudocode: full, lines } }, { text: (ja) => ja, cleanView: false, idaStyle: false, lineNotes: false });
    view.foldBar.click();
    assert.equal(view.code.classList.contains('show-prelude'), true);
    const prelude = () => view.code.querySelectorAll('.ui-pseudocode-line').filter((r) => r.classList.contains('prelude'));
    await settle(() => prelude().length === 5002 && prelude().every((r) => r.children.length > 0), 2000);
    assert.equal(prelude().length, 5002);
    assert.ok(prelude().every((r) => r.children.length > 0), 'every preamble row is highlighted');
    assert.equal(view.code.textContent, full);
  } finally {
    restore();
  }
});

test('the saved selected line is counted within the preamble or the rest, so late preamble rows do not shift it', () => {
  const src = fs.readFileSync(new URL('../../js/ui/product-base.js', import.meta.url), 'utf8');
  assert.match(src, /if \(lineEl\.classList\.contains\('selected'\)\) \{ selectedLineIndex = counts\[\+inPrelude\]; selectedLineInPrelude = inPrelude; break; \}/);
  assert.match(src, /const inPrelude = state\.selectedLineInPrelude === true;\s*const targetLine = \[\.\.\.lineNodes\]\.filter\(\(n\) => n\.classList\.contains\('prelude'\) === inPrelude\)\[state\.selectedLineIndex\];/);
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

test('JS-style reading is reversible, keeps source rows and never links a synthetic read', () => {
  const restore = installFakeDom();
  try {
    const lines = [...PRELUDE, ...BODY.slice(0, 2),
      { kind: 'decl', indent: 1, text: 'uint32_t value = *(uint32_t*)a1;', addr: 4096n },
      { kind: 'stmt', indent: 1, text: '*(uint32_t*)a1 = 0;' },
      { kind: 'stmt', indent: 1, text: '/* start' },
      { kind: 'stmt', indent: 1, text: 'return *a1;' },
      { kind: 'stmt', indent: 1, text: '*/' },
      { kind: 'stmt', indent: 1, text: 'return readUint32(value);' }, BODY.at(-1)];
    const raw = lines.map(lineText).join('\n');
    let patchAddress = null;
    const view = createDecompilerProvenanceView({ value: { pseudocode: raw, lines } }, {
      isPatched: address => address === patchAddress,
      text: ja => ja, hostViewMenu: true, cleanView: false, idaStyle: false, lineNotes: false,
      resolveCallee: name => name === 'readUint32' ? 4096n : null, onOpenCallee() {},
    });
    const mode = () => view.viewMenuItems().find(item => item.label === 'JS風に読む');
    assert.equal(mode().checked, false);
    assert.equal(view.root.querySelector('.ui-reading-hint'), null);
    assert.equal(view.code.textContent, raw);
    mode().action();
    assert.equal(mode().checked, true);
    assert.equal(view.code.classList.contains('wrap'), true);
    const legend = view.root.querySelector('.ui-reading-hint');
    assert.equal(legend.hidden, false);
    assert.equal(legend.textContent, '演算はC準拠。一部はC表記。標準コピーは元の疑似C。');
    const rows = view.code.querySelectorAll('.ui-pseudocode-line');
    assert.equal(rows.length, lines.length);
    assert.equal(rows[0].textContent, PRELUDE[0].text + '\n');
    assert.match(view.code.textContent, /function jump\(a1: uint32\): uint32/);
    assert.match(view.code.textContent, /let value: uint32 = memory\.readUint32\(a1\);/);
    assert.match(view.code.textContent, /memory\.writeUint32\(a1, 0\);/);
    assert.match(view.code.textContent, /return \*a1;/);
    assert.equal(rows[PRELUDE.length + 2].dataset.originalC, lineText(lines[PRELUDE.length + 2]));
    // PR #10217: refreshing an edited patch set must restore the C tooltip.
    const decl = rows[PRELUDE.length + 2];
    const originalTitle = decl.title;
    assert.ok(originalTitle.includes('uint32_t'));
    patchAddress = 4096n;
    view.refreshPatchMarks();
    assert.ok(decl.classList.contains('patched'));
    assert.notEqual(decl.title, originalTitle);
    patchAddress = null;
    view.refreshPatchMarks();
    assert.equal(decl.classList.contains('patched'), false);
    assert.equal(decl.title, originalTitle);
    assert.equal(view.code.querySelectorAll('.tok-fn-link').length, 1);
    assert.equal(view.getCompilableText(), raw);
    view.setStringAt(() => null);
    assert.match(view.code.textContent, /memory\.readUint32/);
    mode().action();
    assert.equal(view.code.textContent, raw);
    assert.equal(legend.hidden, true);
    assert.equal(view.root.querySelector('.ui-reading-hint'), null);
    assert.equal(view.code.classList.contains('wrap'), false);
    view.destroy();
  } finally { restore(); }
});

// REG-OBJC-SLOT-NAMES: a class name on screen still leads to its slot.
test('a class reference reads as the class and opens its slot', () => {
  const restore = installFakeDom();
  try {
    const slot = 0x10291F5D0n;
    const string = 0x1027620F0n;
    const raw = ['void f(void)', '{', '    v1 = [global_10291F5D0 defaultManager];', '    NSLog(&global_1027620F0);', '}'].join('\n');
    const lines = [
      { kind: 'sig', indent: 0, text: 'void f(void)' }, { kind: 'stmt', indent: 0, text: '{' },
      { kind: 'stmt', indent: 1, text: 'v1 = [global_10291F5D0 defaultManager];' },
      { kind: 'stmt', indent: 1, text: 'NSLog(&global_1027620F0);' }, { kind: 'stmt', indent: 0, text: '}' },
    ];
    const opened = [];
    const asked = [];
    const view = createDecompilerProvenanceView({ value: { pseudocode: raw, lines } }, {
      text: (ja) => ja, lineNotes: false,
      tokenActions: (token) => { asked.push(token); return null; },
      onOpenString: (address, literal) => opened.push([address, literal]),
    });
    assert.match(view.code.textContent, /\[global_10291F5D0 defaultManager\]/);
    view.setStringAt(null, new Map([
      [slot, { kind: 'class', name: 'NSFileManager', address: slot }],
      [string, { kind: 'cfstring', name: 'hi there', address: string }],
    ]));
    assert.match(view.code.textContent, /\[NSFileManager defaultManager\]/);
    assert.match(view.code.textContent, /NSLog\(@"hi there"\)/);
    assert.equal(view.getCompilableText(), raw);
    const token = view.code.querySelectorAll('[data-tok]').find((node) => node.textContent === 'NSFileManager');
    view.code.dispatchEvent({ type: 'click', target: token });
    assert.deepEqual(asked, ['global_10291F5D0']);
    const link = view.code.querySelector('.tok-str-link');
    link.dispatchEvent({ type: 'click', stopPropagation() {}, preventDefault() {} });
    assert.deepEqual(opened, [[string, '"hi there"']]);
    view.destroy();
  } finally { restore(); }
});

test('#10201 folds only a contiguous run of ten or more top-of-body declarations', async () => {
  const restore = installFakeDom();
  try {
    const { codeElementHasIdentifier } = await import('../../js/ui/decompiler-provenance.js');
    const header = { kind: 'sig', text: 'int f(void)' };
    const brace = { kind: 'ctrl', text: '{' };
    const locals = Array.from({ length: 10 }, (_, i) => ({ kind: 'decl', indent: 1, text: `int local_${i};` }));
    const stmt = { kind: 'stmt', text: 'work();' };
    const render = lines => createDecompilerProvenanceView({ value: { lines } }, {
      cleanView: false, idaStyle: false, lineNotes: false,
      userVarNames: () => new Map([['local_1', 'renamed'], ['local_2', 'local_9']]),
    });
    for (const lines of [
      [...locals, header, brace, stmt],
      [header, brace, ...locals.slice(1), stmt, ...locals],
      [header, brace, stmt, brace, ...locals],
      [header, ...locals],
    ]) {
      const view = render(lines);
      assert.equal(view.code.querySelector('.ui-decl-fold'), null);
      assert.equal(view.code.querySelectorAll('.is-decl').length, lines.filter(l => l.kind === 'decl').length);
      view.destroy();
    }
    for (const head of [[header, brace], [{ ...header, text: 'int f(void) {' }]]) {
      const view = render([...head, ...locals, stmt, { kind: 'decl', text: 'int later;' }]);
      const group = view.code.querySelector('.ui-local-decls');
      const toggle = view.code.querySelector('.ui-decl-fold');
      assert.equal(group.hidden, true);
      assert.equal(group.children.length, 10);
      assert.equal(view.code.querySelectorAll('.is-decl').length, 11);
      assert.equal(toggle.getAttribute('aria-controls'), group.id);
      assert.equal(toggle.getAttribute('aria-expanded'), 'false');
      assert.equal(codeElementHasIdentifier(view.code, 'renamed'), true);
      assert.equal(codeElementHasIdentifier(view.code, 'local_1'), false);
      assert.equal(codeElementHasIdentifier(view.code, 'local_2'), true, 'rename to an existing local was rejected');
      assert.equal(codeElementHasIdentifier(view.code, 'local_9'), true);
      assert.equal(view.code.textContent, view.getCompilableText());
      toggle.click();
      assert.equal(group.hidden, false);
      assert.equal(view.code.textContent, view.getCompilableText());
      view.destroy();
    }
  } finally { restore(); }
});

test('#10215 a visible helper cannot take the target function comment or locals fold', () => {
  const restore = installFakeDom();
  try {
    // As in prelude-fold.test.mjs, a multi-line static helper stays visible.
    const helper = ['static int sub_710(void)', '{', 'return 0;', '}'].map(text => ({ kind: 'decl', text }));
    const locals = Array.from({ length: 10 }, (_, i) => ({ kind: 'decl', indent: 1, text: `int local_${i};` }));
    for (const [header, brace] of [
      [{ kind: 'sig', text: 'int target(void)' }, { kind: 'ctrl', text: '{' }],
      [{ kind: 'decl', text: '/* unresolved GP/FP return */ int target(void)' }, { kind: 'sig', text: '{' }],
      [{ kind: 'stmt', text: '- (BOOL)openURL:(NSURL *)url' }, { kind: 'ctrl', text: '{' }],
      [{ kind: 'stmt', text: 'int target(void)' }, { kind: 'ctrl', text: '{' }],
    ]) {
      const lines = [...helper, header, brace, ...locals, { kind: 'stmt', text: 'return sub_710();' }, { kind: 'ctrl', text: '}' }];
      const view = createDecompilerProvenanceView({ value: { lines } }, {
        cleanView: false, idaStyle: false, lineNotes: false, functionComment: 'Target note',
      });
      const { code } = view;
      assert.deepEqual(code.querySelectorAll('.is-sig').map(row => row.textContent.trim()), [header.text]);
      assert.ok(code.textContent.includes('// Target note\n' + header.text));
      assert.equal(code.querySelector('.prelude'), null);
      const group = code.querySelector('.ui-local-decls');
      assert.equal(group.hidden, true);
      assert.deepEqual(group.children.map(row => row.textContent.trim()), locals.map(line => line.text));
      view.destroy();
    }
  } finally { restore(); }
});

test('#10215 untagged static C keeps its own note and locals unless a later definition follows', () => {
  const restore = installFakeDom();
  try {
    const locals = Array.from({ length: 10 }, (_, i) => ({ kind: 'decl', indent: 1, text: `int temp_${i};` }));
    const body = [
      ...locals,
      ...['puts("}");', '/* }', 'int fake(void) {', '*/', 'if (ready()) {', 'return 1;', '}', 'return 0;', '}']
        .map(text => ({ kind: 'stmt', text })),
    ];
    const helper = [{ kind: 'stmt', text: 'static int helper(void) {' }, ...body];
    const target = [{ kind: 'stmt', text: 'static int target(void) {' }, ...body];
    for (const prefix of [[], helper]) {
      const view = createDecompilerProvenanceView({ value: { lines: [...prefix, ...target] } }, {
        cleanView: false, idaStyle: false, lineNotes: false, functionComment: 'Target note',
      });
      const { code } = view;
      assert.deepEqual(code.querySelectorAll('.is-sig').map(row => row.textContent.trim()), [target[0].text]);
      assert.ok(code.textContent.includes('// Target note\n' + target[0].text));
      const group = code.querySelector('.ui-local-decls');
      assert.equal(group.hidden, true);
      assert.equal(group.children.length, locals.length);
      assert.ok(code.children.indexOf(group) > code.children.indexOf(code.querySelector('.is-sig')));
      view.destroy();
    }
  } finally { restore(); }
});

test('#10201 a goal jump opens a declaration in a later render chunk without losing its row', async () => {
  const restore = installFakeDom();
  try {
    const lines = [
      { kind: 'decl', text: '/* unresolved GP/FP return */ int sub_10056AB64(void)' },
      { kind: 'sig', text: '{' },
      ...Array.from({ length: 180 }, (_, i) => ({ kind: 'decl', indent: 1, text: `int phi_${i};` })),
      { kind: 'stmt', text: 'return 1;' },
    ];
    lines[170] = { kind: 'decl', indent: 1, text: 'int phi_168 = 1;', source: { addresses: [0x1234n] } };
    let jump, scrolled;
    const view = createDecompilerProvenanceView({ value: { lines } }, {
      cleanView: false, idaStyle: false, lineNotes: false,
      prepareLineHighlights(_lines, jumpToFirst) {
        jump = jumpToFirst;
        return { indices: [181], apply(row) { row.scrollIntoView = () => { scrolled = row; }; } };
      },
    });
    assert.equal(view.code.querySelectorAll('.is-sig').length, 1);
    assert.match(view.code.querySelector('.is-sig').textContent, /sub_10056AB64/);
    assert.equal(view.code.querySelector('.ui-local-decls').hidden, true);
    jump();
    await settle(() => scrolled);
    assert.match(scrolled.textContent, /phi_179/);
    assert.equal(view.code.querySelector('.ui-local-decls').hidden, false);
    assert.equal(view.code.querySelector('.ui-decl-fold').getAttribute('aria-expanded'), 'true');
    view.code.querySelector('.ui-decl-fold').click();
    assert.equal(view.lookupAddress(0x1234n), true);
    assert.equal(view.code.querySelector('.ui-local-decls').hidden, false);
    assert.match(view.code.querySelector('.selected').textContent, /phi_168/);
    assert.equal(view.code.textContent, view.getCompilableText());
    view.destroy();
  } finally { restore(); }
});

test('REG-MULTI-BLOCK-DECL-FOLD: folds stmt-tagged and blank-separated top-of-body declarations while leaving executable code visible', () => {
  const restore = installFakeDom();
  try {
    const header = { kind: 'sig', text: 'uint64_t -[AppController application:didFinishLaunchingWithOptions:](uint64_t self, uint64_t _cmd, uint64_t a3, uint64_t a4)' };
    const brace = { kind: 'ctrl', text: '{' };
    const firstBlock = Array.from({ length: 18 }, (_, i) => ({
      kind: 'decl', indent: 1, text: `uint64_t v${i * 5 + 1}, v${i * 5 + 2}, v${i * 5 + 3}, v${i * 5 + 4}, v${i * 5 + 5};`,
    }));
    const stmtDecls = [
      { kind: 'stmt', indent: 1, text: 'void* v86;' },
      { kind: 'stmt', indent: 1, text: 'void *v87;' },
      { kind: 'stmt', indent: 1, text: 'bool v88;' },
      { kind: 'stmt', indent: 1, text: 'unsigned __int128 v89;' },
      { kind: 'stmt', indent: 1, text: 'hex_vec128_t v90;' },
      { kind: 'stmt', indent: 1, text: 'uint8_t __hex_stack_frame[128] = {0};' },
      { kind: 'stmt', indent: 1, text: 'uint64_t sp = (uintptr_t)&__hex_stack_frame[128];' },
      { kind: 'stmt', indent: 1, text: 'uint8_t *framePtr = (uint8_t *)&__hex_stack_frame[0];' },
      { kind: 'stmt', indent: 1, text: 'uint64_t v91, v92; // [sp+0x20]' },
      { kind: 'stmt', indent: 1, text: 'unsigned v93 = 0, v94 = 0;' },
      { kind: 'stmt', indent: 1, text: '_Alignas(16) uint8_t buf[32];' },
      { kind: 'stmt', indent: 1, text: 'const uint64_t * const v95 = 0;' },
      { kind: 'stmt', indent: 1, text: 'struct Foo v96;' },
      { kind: 'stmt', indent: 1, text: 'uint64_t v97 = (uint64_t)(v89);' },
      { kind: 'decl', indent: 1, text: 'id v98 = (id)((v86));' },
      { kind: 'decl', indent: 1, text: 'const char *v99 = "@[(read)()]";' },
      { kind: 'decl', indent: 1, text: 'NSView *v105;' },
      { kind: 'stmt', indent: 1, text: 'struct Foo *v106 = (struct Foo *)(v86);' },
    ];
    const separator = [
      { kind: 'blank', indent: 0, text: '' },
      { kind: 'comment', indent: 1, text: '// spilled locals' },
    ];
    const secondBlock = Array.from({ length: 12 }, (_, i) => ({
      kind: 'decl', indent: 1, text: `uint32_t v${100 + i * 2}, v${101 + i * 2};`,
    }));
    const trailingBlank = { kind: 'blank', indent: 0, text: '' };
    const firstExec = { kind: 'stmt', indent: 1, text: 'uint64_t s = [a4 absoluteString];' };
    const rest = [
      { kind: 'stmt', indent: 1, text: 'return s;' },
      { kind: 'ctrl', indent: 0, text: '}' },
    ];
    const expectedFolded = firstBlock.length + stmtDecls.length + separator.length + secondBlock.length;
    const view = createDecompilerProvenanceView({
      value: { lines: [header, brace, ...firstBlock, ...stmtDecls, ...separator, ...secondBlock, trailingBlank, firstExec, ...rest] },
    }, { cleanView: false, idaStyle: false, lineNotes: false });
    const group = view.code.querySelector('.ui-local-decls');
    const toggle = view.code.querySelector('.ui-decl-fold');
    assert.ok(group && toggle);
    assert.equal(group.hidden, true);
    assert.equal(group.children.length, expectedFolded);
    assert.equal(toggle.style.counterIncrement, `hex-line ${expectedFolded}`);
    // Trailing blank line and first executable ObjC send stay outside the fold.
    const outsideTexts = view.code.children.filter((el) => el !== toggle && el !== group).map((el) => el.textContent.trim());
    assert.ok(outsideTexts.includes(firstExec.text), 'ObjC call initializer must remain visible');
    assert.equal(outsideTexts.some((t) => t.includes('v86') || t.includes('v100')), false, 'all declaration blocks must be folded');
    assert.equal(view.code.textContent, view.getCompilableText());
    view.destroy();

    // Negative controls: bare assignments, executable initializers, memory
    // subscripts, cast/operator dereferences, binary multiplication, forward
    // tags, and <10 declarations + blank lines or
    // post-bridge executable decls must not fold.
    const nineDecls = Array.from({ length: 9 }, (_, i) => ({ kind: 'decl', indent: 1, text: `uint64_t a_${i};` }));
    for (const nonDecl of [
      { kind: 'stmt', indent: 1, text: 'v1 = v2;' },
      { kind: 'stmt', indent: 1, text: 'result = temp;' },
      { kind: 'stmt', indent: 1, text: 'v1 = v2, v3 = v4;' },
      { kind: 'stmt', indent: 1, text: 'uint64_t x = [a4 absoluteString];' },
      { kind: 'stmt', indent: 1, text: 'id x = (id)[a4 absoluteString];' },
      { kind: 'stmt', indent: 1, text: 'uint64_t x = helper(a3);' },
      { kind: 'stmt', indent: 1, text: 'uint64_t x = *a3;' },
      { kind: 'stmt', indent: 1, text: 'uint64_t x = (uint32_t)*a3;' },
      { kind: 'stmt', indent: 1, text: 'uint64_t x = (const uint32_t *)*pp;' },
      { kind: 'stmt', indent: 1, text: 'uint64_t x = *(uint64_t *)(a3 + 8);' },
      { kind: 'stmt', indent: 1, text: 'uint64_t x = 1 - *a3;' },
      { kind: 'stmt', indent: 1, text: 'uint64_t x = a * *a3;' },
      { kind: 'stmt', indent: 1, text: 'uint64_t x = a3[0];' },
      { kind: 'stmt', indent: 1, text: 'uint64_t x = mask&a3[0];' },
      { kind: 'stmt', indent: 1, text: 'uint64_t x = flag&&a3[0];' },
      { kind: 'stmt', indent: 1, text: 'uint64_t x = (mask)&a3[0];' },
      { kind: 'stmt', indent: 1, text: 'uint64_t x = (a * b)&a3[0];' },
      { kind: 'stmt', indent: 1, text: 'uint64_t x = (&__hex_stack_frame[0])[1];' },
      { kind: 'stmt', indent: 1, text: 'a * b;' },
      { kind: 'stmt', indent: 1, text: 'struct Foo;' },
      { kind: 'blank', indent: 0, text: '' },
    ]) {
      const neg = createDecompilerProvenanceView({
        value: { lines: [header, brace, ...nineDecls, nonDecl, { kind: 'stmt', indent: 1, text: 'return 0;' }, { kind: 'ctrl', text: '}' }] },
      }, { cleanView: false, idaStyle: false, lineNotes: false });
      assert.equal(neg.code.querySelector('.ui-decl-fold'), null, `must not fold across ${JSON.stringify(nonDecl.text)}`);
      neg.destroy();
    }

    // If a leading <10 `decl` block contains an executable initializer, later
    // bridged declarations must not lift it over the 10-line fold threshold.
    for (const laterDecl of [
      [{ kind: 'blank', indent: 0, text: '' }, { kind: 'decl', indent: 1, text: 'uint64_t v_after;' }],
      [{ kind: 'stmt', indent: 1, text: 'void* v86;' }],
    ]) {
      const preBridgeExec = createDecompilerProvenanceView({
        value: {
          lines: [
            header, brace, ...nineDecls.slice(0, 8),
            { kind: 'decl', indent: 1, text: 'int phi_168 = read();' },
            ...laterDecl,
            { kind: 'stmt', indent: 1, text: 'return phi_168;' },
            { kind: 'ctrl', text: '}' },
          ],
        },
      }, { cleanView: false, idaStyle: false, lineNotes: false });
      assert.equal(preBridgeExec.code.querySelector('.ui-decl-fold'), null, 'must not extend across pre-bridge executable decl');
      preBridgeExec.destroy();
    }

    // After crossing a blank line or stmt-tagged decl, an executable kind==='decl'
    // initializer (e.g. `int phi_168 = read();`) must stop the extended fold.
    for (const [prefixCount, bridge] of [
      [9, [{ kind: 'blank', indent: 0, text: '' }]],
      [8, [{ kind: 'stmt', indent: 1, text: 'void* v86;' }]],
    ]) {
      const postBridgeThreshold = createDecompilerProvenanceView({
        value: {
          lines: [
            header, brace, ...nineDecls.slice(0, prefixCount),
            ...bridge,
            { kind: 'decl', indent: 1, text: 'int phi_168 = read();' },
            { kind: 'stmt', indent: 1, text: 'return phi_168;' },
            { kind: 'ctrl', text: '}' },
          ],
        },
      }, { cleanView: false, idaStyle: false, lineNotes: false });
      assert.equal(postBridgeThreshold.code.querySelector('.ui-decl-fold'), null, 'must not fold executable decl after bridge');
      postBridgeThreshold.destroy();

      const tenDecls = Array.from({ length: 10 }, (_, i) => ({ kind: 'decl', indent: 1, text: `uint64_t b_${i};` }));
      const postBridgeCutoff = createDecompilerProvenanceView({
        value: {
          lines: [
            header, brace, ...tenDecls,
            ...bridge,
            { kind: 'decl', indent: 1, text: 'int phi_168 = read();' },
            { kind: 'stmt', indent: 1, text: 'return phi_168;' },
            { kind: 'ctrl', text: '}' },
          ],
        },
      }, { cleanView: false, idaStyle: false, lineNotes: false });
      const cutoffGroup = postBridgeCutoff.code.querySelector('.ui-local-decls');
      assert.ok(cutoffGroup);
      assert.equal(cutoffGroup.children.length, bridge[0].kind === 'blank' ? 10 : 11);
      const visible = postBridgeCutoff.code.children
        .filter((el) => el !== cutoffGroup && !el.classList.contains('ui-decl-fold'))
        .map((el) => el.textContent.trim());
      assert.ok(visible.includes('int phi_168 = read();'), 'executable decl after bridge must stay visible');
      postBridgeCutoff.destroy();
    }

    // A leading warning comment must remain visible above the folded declarations.
    const leading = [
      { kind: 'comment', indent: 1, text: '/* unresolved SIMD argument */' },
      { kind: 'blank', indent: 0, text: '' },
      { kind: 'stmt', indent: 1, text: '// Uncertain input type' },
    ];
    const withOrigin = [
      { ...firstBlock[0], text: 'uint64_t v1 = 5;', source: { addresses: [0x1234n] } },
      ...firstBlock.slice(1),
    ];
    const warn = createDecompilerProvenanceView({
      value: { lines: [header, brace, ...leading, ...withOrigin, firstExec, ...rest] },
    }, { cleanView: false, idaStyle: false, lineNotes: false });
    const sideEffect = createDecompilerProvenanceView({
      value: { lines: [
        header, brace, ...leading, { kind: 'stmt', indent: 1, text: '/* note */ work();' },
        ...withOrigin, firstExec, ...rest,
      ] },
    }, { cleanView: false, idaStyle: false, lineNotes: false });
    assert.equal(sideEffect.code.querySelector('.ui-decl-fold'), null, 'do not skip real code beside a comment');
    sideEffect.destroy();
    const warnToggle = warn.code.querySelector('.ui-decl-fold');
    const warnGroup = warn.code.querySelector('.ui-local-decls');
    assert.ok(warnToggle && warnGroup, 'a body comment must not disable folding');
    assert.equal(warnGroup.hidden, true);
    assert.equal(warnGroup.children.length, firstBlock.length);
    assert.equal(warnToggle.style.counterIncrement, `hex-line ${firstBlock.length}`);
    const warnTexts = warn.code.children.slice(2, 5).map(el => el.textContent.trim());
    assert.deepEqual(warnTexts, leading.map(line => line.text));
    assert.equal(warn.code.children[5], warnToggle);
    assert.equal(warn.code.textContent, warn.getCompilableText());
    warnToggle.click();
    assert.equal(warnGroup.hidden, false);
    assert.equal(warnToggle.style.counterIncrement, '');
    assert.equal(warn.code.textContent, warn.getCompilableText());
    warnToggle.click();
    assert.equal(warnGroup.hidden, true);
    assert.equal(warn.lookupAddress(0x1234n), true);
    assert.equal(warnGroup.hidden, false, 'address navigation reveals the same folded row');
    assert.match(warn.code.querySelector('.selected').textContent, /v1 = 5/);
    assert.equal(warn.code.textContent, warn.getCompilableText());
    warn.destroy();
  } finally { restore(); }
});

test('declaration fold leaves ambiguous pointers, VLA effects and executable tagged statements visible', () => {
  const restore = installFakeDom();
  try {
    const header = [
      { kind: 'sig', text: 'void runTest(int (*NSRead)(int), int (*NSZero)(void), int NSTally, volatile int *p)' },
      { kind: 'ctrl', text: '{' },
    ];
    const end = [{ kind: 'stmt', text: 'return;' }, { kind: 'ctrl', text: '}' }];
    const late = { kind: 'decl', indent: 1, text: 'unsigned later;' };
    const cases = [
      ['stmt', 'a*b;'], ['stmt', 'a *b;'], ['stmt', 'a* b;'], ['stmt', 'a * *b;'],
      ['stmt', 'a**b;'], ['stmt', 'a/*x*/ *b;'],
      ['stmt', 'NSTally * *p;'], ['stmt', 'NSTally**p;'],
      ['stmt', 'id result = @(n);'],
      ['stmt', 'uint64_t arr[size()];'], ['stmt', 'uint64_t arr[++n];'],
      ['stmt', 'uint64_t arr[*p];'], ['stmt', 'uint64_t arr[n];'],
      ['decl', 'uint64_t arr[size()];'], ['decl', 'uint64_t arr[3][++n];'],
      ['decl', 'uint64_t arr[n];'], ['decl', 'uint64_t tracked = read();'],
      ['decl', 'id result = @(n);'],
      ['decl', 'int value __attribute__((cleanup(drop)));'],
      ['decl', 'int value __attribute__((__cleanup__(drop)));'],
      ['stmt', '__attribute__((cleanup(drop))) int value;'],
      ['stmt', '__attribute__((__cleanup__(drop))) int value;'],
      ...['(read)()', '((read))()', '(read) (n)', '(cond ? read1 : read2)()', '(uint64_t)((read)())', 'x**p',
        '(NSRead)(5)', '(NSZero)()', '(dispatch_cb)(5)', '(uint64_t)()'].flatMap(
        expr => [['stmt', 'uint64_t value = ' + expr + ';'], ['decl', 'uint64_t value = ' + expr + ';']],
      ),
    ];
    for (const count of [9, 10]) {
      const locals = Array.from({ length: count }, (_, i) => ({ kind: 'decl', indent: 1, text: `int local_${i};` }));
      for (const [kind, text] of cases) {
        for (const gap of [[], [{ kind: 'blank', text: '' }]]) {
          const view = createDecompilerProvenanceView({
            value: { lines: [...header, ...locals, ...gap, {kind, text, indent: 1}, late, ...end] },
          }, { cleanView: false, idaStyle: false, lineNotes: false });
          const label = `${count} declarations; ${kind}; ${text}; gap=${gap.length}`;
          const group = view.code.querySelector('.ui-local-decls');
          if (count === 9) assert.equal(Boolean(group), false, label);
          else {
            assert.ok(group, label);
            assert.equal(group.hidden, true, label);
            assert.deepEqual(group.children.map(el => el.textContent.trim()), locals.map(line => line.text), label);
          }
          const visible = view.code.children.filter(el => el !== group).map(el => el.textContent.trim());
          assert.ok(visible.includes(text) && visible.includes(late.text), label);
          assert.equal(view.code.textContent, view.getCompilableText(), label);
          view.destroy();
        }
      }
    }
  } finally { restore(); }
});

test('REG-READER-FRAME: JS copy maps complete fixed frames, keeps widths and does not alter C', async () => {
  const { readingLine } = await import('../../js/decompiler/reading-view.js');
  assert.equal(readingLine('unsigned __int8 bytes[32];'), 'let bytes: uint8[32];');
  assert.equal(readingLine('int16_t buffer[0x10];'), 'let buffer: int16[0x10];');
  for (const raw of ['int a[f()];', 'int a[n];', 'int a[2] = {1, 2};', 'int (*fn)[2];'])
    assert.equal(readingLine(raw), raw);
  const restore = installFakeDom();
  try {
    const frame = ['unsigned int v1, t1, t2;', '', 'struct stack_frame {',
      'unsigned __int64 saved_x29, saved_x30;', 'unsigned __int8 local_40[32];',
      'uint32_t local_20, local_1c;', 'uint8_t gap_18[8];', 'uint32_t local_10, local_c;',
      'uint8_t gap_8[8];', '} frame;', 'frame.local_10 = work();'];
    const file = {};
    const render = (token, body = frame) => {
      const lines = [...PRELUDE, ...BODY.slice(0,2), ...body.map(text => ({ text, kind: text ? 'stmt' : 'blank', indent:1 })), BODY.at(-1)];
      return createDecompilerProvenanceView({value:{lines}}, {
        wrapFile: token, text: ja=>ja, hostViewMenu:true, cleanView:false, idaStyle:false, lineNotes:false,
      });
    };
    const first = render(file);
    const c = first.getCompilableText();
    first.viewMenuItems().find(item => item.label === 'JS風に読む').action();
    const js = first.getReadingText();
    assert.match(js, /type stack_frame = \{/);
    assert.match(js, /saved_x29: uint64; saved_x30: uint64;/);
    assert.match(js, /local_40: uint8\[32\];/);
    assert.match(js, /}; let frame: stack_frame;/);
    assert.doesNotMatch(js, /extern|unsigned __int|struct stack_frame/);
    assert.equal(js.split('\n').length, frame.length + 3);
    assert.ok(first.code.textContent.endsWith(js));
    assert.equal(first.getCompilableText(), c);
    assert.doesNotMatch(first.code.querySelector('.ui-local-decls').textContent, /work\(/);
    first.destroy();
    const reopened = render(file);
    assert.equal(reopened.getReadingText(), js);
    assert.ok(reopened.code.textContent.endsWith(js));
    const other = render({});
    assert.equal(other.code.textContent, c);
    assert.equal(other.getReadingText(), null);
    const unsafe = render(file, ['struct stack_frame {', 'uint32_t local_4;', 'unsigned __int8 local_40[fn()];', '} frame;']);
    assert.match(unsafe.getReadingText(), /struct stack_frame \{\s+uint32_t local_4;/);
    assert.equal(unsafe.code.querySelector('.ui-local-decls'), null);
    const { resetReadingMode } = await import('../../js/ui/decompiler-provenance.js');
    resetReadingMode(file);
    const explicitC = render(file);
    assert.equal(explicitC.getReadingText(), null);
    assert.equal(explicitC.code.textContent, c);
    for (const view of [reopened, other, unsafe, explicitC]) view.destroy();
  } finally { restore(); }
});

test('reading syntax keeps width, signedness, evaluation order and ambiguous C expressions', async () => {
  const { readingLine } = await import('../../js/decompiler/reading-view.js');
  assert.equal(readingLine('void reset(void)', true), 'function reset(): void');
  assert.equal(readingLine('unsigned __int64 f(int32_t* p, int n)', true),
    'function f(p: Pointer<int32>, n: int32): uint64');
  assert.equal(readingLine('int32_t a, b;'), 'let a: int32, b: int32;');
  assert.equal(readingLine('    return (uint32_t)a1 << 1;'), '    return uint32(a1) << 1;');
  assert.equal(readingLine('if ((uint8_t)x != 0) {'), 'if (uint8(x) != 0) {');
  assert.equal(readingLine('return *(int16_t*)((uint64_t)p + 4);'), 'return memory.readInt16(uint64(p) + 4);');
  assert.equal(readingLine('v = *p; // old'), 'v = memory.read(p); // old');
  assert.equal(readingLine('*p = 0;'), 'memory.write(p, 0);');
  for (const c of [
    '*p += 2;', '*p++ = n;', '*p = a, b;', 'return *p + 1;', 'return *(int32_t*)p + 1;',
    'return *(int32_t*)(uint64_t)p + 4;', 'return (uint32_t)x++;', 'return (uint32_t)f();',
    'return (uint32_t)x[i];', 'const char* message = "let a = *p;";', '/* *p = 0; */',
    'int *p, n;', 'volatile int* p;', 'return *(uint32_t*)(p + offset());',
  ]) assert.equal(readingLine(c), c);
});

test('REG-READER-TYPES: preserve return evidence and group only same-type locals in JS rows and copy', () => {
  const restore = installFakeDom();
  try {
    const header = '/* unresolved GP/FP return */ uint64_t sub_10056AB64(uint64_t a1)';
    const body = [
      'unsigned __int128 t3, t4, t5, t7, t10, t11;',
      'unsigned int v1, t1, t2, t6, t8, t9;',
      'struct stack_frame {', 'unsigned __int64 * local_c8;', 'unsigned int local_d8;',
      'double local_b0;', 'uint64_t saved_regs[4];', '} frame;',
      'unsigned int x = mix((uint32_t)a1, (uint8_t)t1);', 'return x;',
    ];
    const lines = [{ kind: 'decl', text: header }, { kind: 'sig', text: '{' },
      ...body.map(text => ({ kind: 'stmt', indent: 1, text })), BODY.at(-1)];
    const view = createDecompilerProvenanceView({ value: { lines } }, {
      hostViewMenu: true, text: ja => ja, cleanView: false, idaStyle: false, lineNotes: false,
    });
    const c = view.getCompilableText();
    view.viewMenuItems().find(item => item.label === 'JS風に読む').action();
    const expected = [
      '/* unresolved GP/FP return */ function sub_10056AB64(a1: uint64): uint64', '{',
      '    let (t3, t4, t5, t7, t10, t11): uint128;',
      '    let (v1, t1, t2, t6, t8, t9): uint32;',
      '    type stack_frame = {', '    local_c8: Pointer<uint64>;', '    local_d8: uint32;',
      '    local_b0: double;', '    saved_regs: uint64[4];', '    }; let frame: stack_frame;',
      '    let x: uint32 = mix(uint32(a1), uint8(t1));', '    return x;', '}',
    ].join('\n');
    assert.equal(view.getReadingText(), expected);
    assert.equal(view.code.textContent, expected);
    assert.equal(view.code.querySelectorAll('.ui-pseudocode-line').length, lines.length);
    assert.equal(view.getCompilableText(), c);
    view.destroy();
  } finally { restore(); }
});

test('REG-READER-OPERANDS: casts stay on their own operands and ambiguous arguments stay in C', async () => {
  const { readingLine, createReadingProjector } = await import('../../js/decompiler/reading-view.js');
  assert.equal(readingLine('return (uint64_t)a+(uint32_t)b;'), 'return uint64(a) + uint32(b);');
  assert.equal(readingLine('if (x<(int32_t)limit) {'), 'if (x < int32(limit)) {');
  assert.equal(readingLine('    mix(a,(unsigned __int8)b); // tag'), '    mix(a, uint8(b)); // tag');
  assert.equal(readingLine('*p = (uint16_t)x;'), 'memory.write(p, uint16(x));');
  assert.equal(readingLine('return (uint8_t)x >> (uint32_t)y;'), 'return uint8(x) >> uint32(y);');
  assert.equal(readingLine('int f(int a,int b){', true), 'function f(a: int32, b: int32): int32 {');
  assert.equal(readingLine('if ((uint8_t)x&&ok){'), 'if (uint8(x) && ok) {');
  assert.equal(readingLine('return *(uint32_t*)(p+4);'), 'return memory.readUint32(p + 4);');
  for (const c of [
    'int a, *b, c;', 'int a = first(x), b = second(y);', 'int a = (x, y);',
    'int v = mix(x, next(y, z));', 'int x = mix(a, (uint32_t)b++);',
    'return x + (uint16_t)f();', 'if (x < (int32_t)p[i]) {', '*p = (int32_t)x, y;',
    'mix((uint8_t)x, (y, z));', 'mix((uint8_t)x, foo[1]);',
    'while (x);', 'int (foo);', 'int n = sizeof((uint8_t)x,y);', 'return((unsigned int)x,y);',
  ]) assert.equal(readingLine(c), c);
  const frame = ['struct stack_frame {', 'double local_b0;', 'int *local_c8, local_d8;', '} frame;'];
  const project = createReadingProjector(i => frame[i] ?? '');
  assert.deepEqual(frame.map((line, i) => project(line, i, false)), frame);
  const bad = '/* unresolved GP/FP return */ uint64_t f(/* unknown */)';
  assert.equal(readingLine(bad, true), bad);
});

test('REG-READER-GROUP-INIT: keep each initializer with its declarator and preserve the source rows', () => {
  const restore = installFakeDom();
  try {
    // CodeFuse ARM64 infinite_loop, test_control_flow_l2 and non_local_jump.
    const body = [
      'unsigned int res, t1, v1 = 0;', 'unsigned int t12, t13, sv_20 = 0, v2 = 0;',
      'void *t8, *t9, *t14;', 'void *t3, *v3 = (void *)completed_0;',
      'while ( 1 )', 'if ( *a1 != 0 )', 'longjmp((void *)jump_buffer, 1);',
      't1 = (v1 >> 34) + ((unsigned __int64)v1 >> 63);',
    ];
    const lines = [{ kind: 'sig', text: 'void f(unsigned int *a1)' }, BODY[1],
      ...body.map(text => ({ kind: 'stmt', indent: 1, text })), BODY.at(-1)];
    const view = createDecompilerProvenanceView({ value: { lines } }, {
      hostViewMenu: true, text: ja => ja, cleanView: false, idaStyle: false, lineNotes: false,
    });
    const c = lines.map(lineText).join('\n');
    const mode = () => view.viewMenuItems().find(item => item.label === 'JS風に読む');
    mode().action();
    const expected = [
      'function f(a1: Pointer<uint32>): void', '{',
      '    let (res, t1): uint32, v1: uint32 = 0;',
      '    let (t12, t13): uint32, sv_20: uint32 = 0, v2: uint32 = 0;',
      '    let (t8, t9, t14): Pointer<void>;',
      '    let t3: Pointer<void>, v3: Pointer<void> = Pointer<void>(completed_0);',
      '    while (1)', '    if (memory.read(a1) != 0)', '    longjmp(Pointer<void>(jump_buffer), 1);',
      '    t1 = (v1 >> 34) + (uint64(v1) >> 63);', '}',
    ].join('\n');
    assert.equal(view.getReadingText(), expected);
    assert.equal(view.code.textContent, expected);
    const rows = view.code.querySelectorAll('.ui-pseudocode-line');
    assert.equal(rows.length, lines.length);
    for (let i = 2; i < lines.length - 1; i++) assert.equal(rows[i].dataset.originalC, lineText(lines[i]));
    assert.equal(view.getCompilableText(), c);
    mode().action();
    assert.equal(view.code.textContent, c);
    view.destroy();
  } finally { restore(); }
});

test('REG-READER-NESTED: retain operand scope, literal suffixes and order in nested conversions', async () => {
  const { readingLine } = await import('../../js/decompiler/reading-view.js');
  assert.equal(readingLine('t10 = ~(((unsigned __int128)0x300000003 << 64) | 0x300000003);'),
    't10 = ~((uint128(0x300000003) << 64) | 0x300000003);');
  assert.equal(readingLine('return ((unsigned __int64)(a1 - 1u) * (a1 - 2u) >> 1) + a1 - 1;'),
    'return (uint64(a1 - 1u) * (a1 - 2u) >> 1) + a1 - 1;');
  assert.equal(readingLine('return a1 > 0 ? (unsigned int)a1 << 1 : -(unsigned int)a1;'),
    'return a1 > 0 ? uint32(a1) << 1 : -uint32(a1);');
  assert.equal(readingLine('return a1 > 0 ? (unsigned int)(a2 > 0 ? a2 : 0) * a1 : 0;'),
    'return a1 > 0 ? uint32(a2 > 0 ? a2 : 0) * a1 : 0;');
  assert.equal(readingLine('v1 = 4ULL * (int)v2;'), 'v1 = 4ULL * int32(v2);');
  assert.equal(readingLine('printf((const char *)_d_3, 21);'), 'printf(Pointer<const char>(_d_3), 21);');
  assert.equal(readingLine('if ( *(int16_t *)(p + 4) >= 1 )'), 'if (memory.readInt16(p + 4) >= 1)');
  assert.equal(readingLine('if ( (void *)completed_0 == v2 )'), 'if (Pointer<void>(completed_0) == v2)');
  assert.equal(readingLine('if ( _setjmp((void *)jump_buffer) != 0 )'), 'if (_setjmp(Pointer<void>(jump_buffer)) != 0)');
  assert.equal(readingLine('int x = Pointer<int>(input);'), 'let x: int32 = Pointer<int>(input);');
  assert.equal(readingLine('return (int)Box<uint32_t>(x);'), 'return (int)Box<uint32_t>(x);');
  for (const c of [
    'void *p, q = 0;', 'int *p, *q, **r;', 'int a, b = f(x);', 'int a, b = x, 0;',
    'int a, b = (v, w);', 'int a, b = values[0];', 'int a, b = x++;', 'int (*f)(int), g;',
    'return (int)(a + b)[i];', 'return ((int)f()) + 1;', 'return ((int)x++) + y;',
    'return (int)(x, y);', 'return (int)(a + b;', 'return (int)(a ? x) : y;',
    'return (int)(x ? : y);', 'return (int)(a + b) = 3;', 'return (int)(a + b)->c;',
    'return (void *)p + 1;', 'return (volatile int *)p;', 'return *(void **)p;',
    'if ( *p++ == 0 )', 'if ( *p + 1 != 0 )', 'if ( *p != *q )', 'if ( *p != action() )',
  ]) assert.equal(readingLine(c), c);
});

test('REG-READER-WIDTH: IDA memory sizes carry no implied signedness', async () => {
  const { readingLine } = await import('../../js/decompiler/reading-view.js');
  assert.equal(readingLine('if ( *(_QWORD *)unk_12FC8 != 0 )'), 'if (memory.readQword(unk_12FC8) != 0)');
  assert.equal(readingLine('*(_BYTE *)completed_0 = 1;'), 'memory.writeByte(completed_0, 1);');
  assert.equal(readingLine('v1 = *(_DWORD *)(p + 4);'), 'v1 = memory.readDword(p + 4);');
  assert.equal(readingLine('return *(_WORD *)p;'), 'return memory.readWord(p);');
  assert.equal(readingLine('__cxa_finalize(*(_QWORD *)__dso_handle);'),
    '__cxa_finalize(memory.readQword(__dso_handle));');
  for (const c of ['return *(_QWORD *)p + 8;', '*(_BYTE *)p += 1;', 'return *(_UNKNOWN *)p;',
    'foo(*p, *q);', 'foo(*(unsigned int *)p + 1);', 'foo(*p++, 1);',
    'if ( *(_DWORD *)p + 1 != 0 )', 'return *(_WORD *)items[i];']) assert.equal(readingLine(c), c);
});

test('only reader-generated tokens lose navigation on a reformatted line', async () => {
  const restore = installFakeDom();
  try {
    const { appendHighlighted } = await import('../../js/ui/decompiler-provenance.js');
    const row = new FakeElement('span');
    const calls = [];
    const options = { reading: true, resolveCallee: name => { calls.push(name); return 1000n; }, onOpenCallee() {} };
    appendHighlighted(row, 'int32_t out = Pointer<4;', options);
    appendHighlighted(row, 'int32_t v = memory.read(p);', options);
    appendHighlighted(row, 'int32_t* p = *memory;', options);
    appendHighlighted(row, 'int32_t let = function(3);', options);
    const tokens = row.querySelectorAll('[data-tok]').map(el => el.getAttribute('data-tok'));
    assert.deepEqual(tokens, ['out', 'Pointer', 'v', 'memory', 'read', 'p', 'p', 'memory', 'let', 'function']);
    assert.deepEqual(calls, ['read', 'function']);
  } finally { restore(); }
});

test('REG-X86-NOTE-STYLE: x86_64 shows a plain-only notice and keeps the saved ARM64 choice', async () => {
  const { renderSecondaryRoute } = await import('../../js/ui/secondary.js');
  const { lang, setLang } = await import('../../js/i18n.js');
  const restore = installFakeDom();
  const previous = lang();
  try {
    const state = { architecture:'x86_64' };
    const app = {
      store:{ get:key => state[key] }, prefs:{ explain:true, noteStyle:'both' },
      setExplain(on) { this.prefs.explain = on; },
    };
    const settings = () => renderSecondaryRoute(app, {}, { route:{ id:'settings' } }).root;
    const styles = root => root.querySelectorAll('.ui-segment').find(group => group.dataset.settingGroup === 'note-style');
    setLang('en');
    const root = settings();
    assert.equal(styles(root), undefined);
    assert.match(root.textContent, /x86_64.*plain language/i);
    root.querySelector('.ui-choice-row.toggle').click();
    assert.doesNotMatch(root.textContent, /x86_64/);
    root.querySelector('.ui-choice-row.toggle').click();
    assert.equal(styles(root), undefined);
    assert.equal(app.prefs.noteStyle, 'both');
    setLang('ja');
    assert.match(settings().textContent, /x86_64.*文章/);
    state.architecture = 'arm64';
    const group = styles(settings());
    assert.equal(group.children.length, 3);
    assert.equal(group.children[0].textContent, '文章');
    assert.equal(group.children[2].getAttribute('aria-checked'), 'true');
  } finally {
    setLang(previous);
    restore();
  }
});

test('REG-OBJC-FRAME-FOLD folds the generated frame through argument saves while retaining real effects', () => {
  const restore = installFakeDom();
  try {
    const render = (fields, init) => {
      const lines = [
        'extern void __hex_save_entry_registers(uint64_t *slots, const char *registers); // stores the listed registers\' values at entry',
        'bool -[App start:options:](id self, SEL _cmd, id a3, id a4)', '{',
        ...Array.from({length:10}, (_,i) => 'uint64_t v' + i + ';'),
        'struct stack_frame {', ...fields, '} frame;', '', ...init,
        'v2 = [a3 firstObject];', 'return v2;', '}',
      ].map((text, i) => ({text, kind: i === 1 ? 'sig' : i === 0 ? 'decl' : 'stmt'}));
      return createDecompilerProvenanceView({value:{lines}}, {cleanView:false,idaStyle:false,lineNotes:false});
    };
    const fields = ['uint8_t local_f0[8];', 'uint64_t local_d0, local_c8, local_d8;', 'uint64_t saved_regs[4];'];
    const init = ['v1 = frame.local_f0;', '__hex_save_entry_registers(frame.saved_regs, "x20 x19 x29 x30");',
      'frame.local_d0 = a3;', 'frame.local_c8 = a4;', 'frame.local_d8 = self;'];
    const view = render(fields, init);
    const group = view.code.querySelector('.ui-local-decls');
    assert.equal(group.hidden, true);
    assert.match(group.textContent, /frame\.local_d8 = self;/);
    assert.doesNotMatch(group.textContent, /firstObject/);
    assert.equal(view.code.textContent, view.getCompilableText());
    view.code.querySelector('.ui-decl-fold').click();
    assert.equal(group.hidden, false);
    view.destroy();
    for (const [f, i] of [[fields, ['frame.local_d0 = work();']], [fields, ['v1 = *frame.local_f0;']],
      [['uint8_t local_f0[count()];', ...fields], init]]) {
      const bad = render(f, i);
      assert.doesNotMatch(bad.code.querySelector('.ui-local-decls').textContent, /work\(|count\(|\*frame\./);
      bad.destroy();
    }
  } finally { restore(); }
});

test('REG-READER-SCOPE: keep unevaluated operands and nested templates intact', async () => {
  const { readingLine } = await import('../../js/decompiler/reading-view.js');
  for (const source of [
    'return (uint64_t)sizeof *p + 1;', 'x = (int)sizeof -n;',
    'return (int)Box<Wrap<int>>(x);', 'return (int)Box<Wrap<int> >(x);',
    'return (int)Box<Wrap<Inner<int>>>(x);',
    'return decltype(*p);', 'return noexcept(*p);', 'return __alignof__(*p);',
    'return (uint64_t)(double)*p;', 'return (uint64_t)(float)-a;',
    'return (uint32_t)( int )*p;', 'return (int)(my_type)*p;', 'return (int)(_DWORD)&x;',
    'int(*p);', 'uint32_t(*p);', '_QWORD(*p);',
    'ssize_t(*p);', 'ptrdiff_t(*p);', 'va_list(*p);', 'FILE(*p);',
    'DWORD(*p);', 'BYTE(*p);', 'BOOL(*p);', 'HANDLE(*p);',
  ]) assert.equal(readingLine(source), source, source);
  assert.equal(readingLine('return (uint32_t)x << 2 >> 1;'), 'return uint32(x) << 2 >> 1;');
});
