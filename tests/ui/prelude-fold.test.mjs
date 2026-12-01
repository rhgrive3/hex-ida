import assert from 'node:assert/strict';
import fs from 'node:fs';
import test from 'node:test';

class FakeNode {
  constructor(nodeType = 1) {
    this.nodeType = nodeType;
    this.parentNode = null;
    this.childNodes = [];
  }
  get children() {
    return this.childNodes.filter((n) => n.nodeType === 1);
  }
  get isConnected() {
    let cur = this;
    while (cur) {
      if (cur === globalThis.document?.body || cur === globalThis.document?.documentElement) return true;
      cur = cur.parentNode;
    }
    return false;
  }
  contains(target) {
    let cur = target;
    while (cur) {
      if (cur === this) return true;
      cur = cur.parentNode;
    }
    return false;
  }
  append(...nodes) {
    for (const item of nodes) {
      if (item == null) continue;
      if (typeof item === 'string') {
        const tn = new FakeTextNode(item);
        tn.parentNode = this;
        this.childNodes.push(tn);
      } else if (item.nodeType === 11) {
        for (const child of [...item.childNodes]) {
          child.parentNode = this;
          this.childNodes.push(child);
        }
        item.childNodes.length = 0;
      } else {
        if (item.parentNode) item.remove();
        item.parentNode = this;
        this.childNodes.push(item);
      }
    }
  }
  prepend(...nodes) {
    for (const item of [...nodes].reverse()) {
      if (item == null) continue;
      if (typeof item === 'string') {
        const tn = new FakeTextNode(item);
        tn.parentNode = this;
        this.childNodes.unshift(tn);
      } else {
        if (item.parentNode) item.remove();
        item.parentNode = this;
        this.childNodes.unshift(item);
      }
    }
  }
  appendChild(node) { this.append(node); return node; }
  replaceChildren(...nodes) {
    for (const child of this.childNodes) child.parentNode = null;
    this.childNodes.length = 0;
    this.append(...nodes);
  }
  remove() {
    if (!this.parentNode) return;
    const idx = this.parentNode.childNodes.indexOf(this);
    if (idx >= 0) this.parentNode.childNodes.splice(idx, 1);
    this.parentNode = null;
  }
}

class FakeTextNode extends FakeNode {
  constructor(text) {
    super(3);
    this._text = String(text);
  }
  get textContent() { return this._text; }
  set textContent(v) { this._text = String(v); }
}

class FakeFragment extends FakeNode {
  constructor() { super(11); }
}

class FakeClassList {
  constructor() { this.set = new Set(); }
  _sync(str) { this.set = new Set(String(str || '').split(/\s+/).filter(Boolean)); }
  add(...names) { for (const n of names) if (n) this.set.add(n); }
  remove(...names) { for (const n of names) this.set.delete(n); }
  contains(name) { return this.set.has(name); }
  toggle(name, force) {
    if (force === undefined) {
      if (this.set.has(name)) { this.set.delete(name); return false; }
      this.set.add(name); return true;
    }
    if (force) { this.set.add(name); return true; }
    this.set.delete(name); return false;
  }
}

class FakeElement extends FakeNode {
  constructor(tag) {
    super(1);
    this.tagName = String(tag).toUpperCase();
    this.classList = new FakeClassList();
    this.attributes = new Map();
    this.listeners = new Map();
    this.style = {};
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
  setAttribute(k, v) {
    const val = String(v);
    this.attributes.set(k, val);
    if (k === 'id') this.id = val;
    if (k === 'hidden') this.hidden = true;
  }
  getAttribute(k) {
    return this.attributes.has(k) ? this.attributes.get(k) : null;
  }
  removeAttribute(k) {
    this.attributes.delete(k);
    if (k === 'hidden') this.hidden = false;
  }
  get textContent() {
    return this.childNodes.map((n) => n.textContent).join('');
  }
  set textContent(v) {
    for (const c of this.childNodes) c.parentNode = null;
    this.childNodes = [];
    if (v !== '' && v != null) this.append(String(v));
  }
  addEventListener(type, fn) {
    if (!this.listeners.has(type)) this.listeners.set(type, new Set());
    this.listeners.get(type).add(fn);
  }
  removeEventListener(type, fn) {
    this.listeners.get(type)?.delete(fn);
  }
  dispatchEvent(ev) {
    const event = { target: this, currentTarget: this, defaultPrevented: false, preventDefault() { this.defaultPrevented = true; }, stopPropagation() {}, ...ev };
    for (const fn of [...(this.listeners.get(event.type) || [])]) fn(event);
    return !event.defaultPrevented;
  }
  click() {
    this.dispatchEvent({ type: 'click' });
  }
  querySelectorAll(selector) {
    const out = [];
    const cls = selector.startsWith('.') ? selector.slice(1) : null;
    const walk = (node) => {
      for (const ch of node.children) {
        if (cls ? ch.classList.contains(cls) : ch.tagName.toLowerCase() === selector.toLowerCase()) {
          out.push(ch);
        }
        walk(ch);
      }
    };
    walk(this);
    return out;
  }
  querySelector(selector) {
    return this.querySelectorAll(selector)[0] || null;
  }
}

function installFakeDom() {
  const prevDoc = globalThis.document;
  const doc = {
    body: new FakeElement('body'),
    documentElement: new FakeElement('html'),
    createElement: (tag) => new FakeElement(tag),
    createTextNode: (text) => new FakeTextNode(text),
    createDocumentFragment: () => new FakeFragment(),
    addEventListener() {},
    removeEventListener() {},
    querySelector: () => null,
  };
  globalThis.document = doc;
  return () => { globalThis.document = prevDoc; };
}

const {
  createDecompilerProvenanceView,
  findSignatureLineIndex,
  preludeLength,
} = await import('../../js/ui/decompiler-provenance.js');
const { setLang, t } = await import('../../js/i18n.js');

test('preludeLength and findSignatureLineIndex handle #pragma, #define multiline, static inline helpers, and multiline typedef struct', () => {
  const lines = [
    { kind: 'decl', indent: 0, text: '#if defined(__GNUC__) && !defined(__clang__)' },
    { kind: 'decl', indent: 0, text: '#pragma GCC optimize("no-strict-aliasing")' },
    { kind: 'decl', indent: 0, text: '#endif' },
    { kind: 'decl', indent: 0, text: '#include <stdint.h>' },
    { kind: 'decl', indent: 0, text: '#define MY_MACRO(x) \\' },
    { kind: 'decl', indent: 0, text: '  ((uint32_t)(x))' },
    { kind: 'decl', indent: 0, text: 'typedef unsigned __int128 uint128;' },
    { kind: 'decl', indent: 0, text: 'typedef struct MyPair {' },
    { kind: 'decl', indent: 1, text: 'uint64_t lo;' },
    { kind: 'decl', indent: 1, text: 'uint64_t hi;' },
    { kind: 'decl', indent: 0, text: '} MyPair;' },
    { kind: 'decl', indent: 0, text: '#ifndef __HEX_UNUSED' },
    { kind: 'decl', indent: 0, text: '#define __HEX_UNUSED __attribute__((unused))' },
    { kind: 'decl', indent: 0, text: '#endif' },
    { kind: 'decl', indent: 0, text: 'static inline __HEX_UNUSED double __hex_u64_to_f64(uint64_t u){union{uint64_t i;double d;}v;v.i=u;return v.d;}' },
    { kind: 'decl', indent: 0, text: 'extern int helper_fn(int a);' },
    { kind: 'blank', indent: 0, text: '' },
    { kind: 'sig', indent: 0, text: 'int target_fn(int a1)' },
    { kind: 'ctrl', indent: 0, text: '{' },
    { kind: 'stmt', indent: 1, text: 'return a1 + 1;' },
    { kind: 'ctrl', indent: 0, text: '}' },
  ];
  assert.equal(preludeLength(lines), 17);
  const strLines = lines.map((l) => (l.kind === 'blank' ? '' : '    '.repeat(l.indent) + l.text));
  assert.equal(findSignatureLineIndex(strLines), 17);
  assert.equal(preludeLength(strLines), 17);
});

test('preludeLength still stops before non-inline static helper function definition', () => {
  const lines = [
    { kind: 'decl', indent: 0, text: 'typedef unsigned int uint32_t;' },
    { kind: 'decl', indent: 0, text: 'static int sub_710(void)' },
    { kind: 'decl', indent: 0, text: '{' },
    { kind: 'decl', indent: 1, text: 'return 0;' },
    { kind: 'decl', indent: 0, text: '}' },
    { kind: 'sig', indent: 0, text: 'int main(void)' },
    { kind: 'ctrl', indent: 0, text: '{' },
    { kind: 'stmt', indent: 1, text: 'return sub_710();' },
    { kind: 'ctrl', indent: 0, text: '}' },
  ];
  assert.equal(preludeLength(lines), 1);
});

test('createDecompilerProvenanceView defaults prelude folded with accessible foldBar, i18n, and full getCompilableText()', () => {
  const restoreDom = installFakeDom();
  try {
    const rawLines = [
      { kind: 'decl', indent: 0, text: '#pragma GCC optimize("no-strict-aliasing")' },
      { kind: 'decl', indent: 0, text: 'typedef __UINT64_TYPE__ uint64;' },
      { kind: 'decl', indent: 0, text: '#define FOO 1' },
      { kind: 'decl', indent: 0, text: 'extern int bar(int);' },
      { kind: 'sig', indent: 0, text: 'int sample_fn(int a1)' },
      { kind: 'ctrl', indent: 0, text: '{' },
      { kind: 'stmt', indent: 1, text: 'return bar(a1);' },
      { kind: 'ctrl', indent: 0, text: '}' },
    ];
    // Add >200 lines to verify chunked rendering never truncates getCompilableText()
    const manyLines = [
      ...rawLines.slice(0, 6),
      ...Array.from({ length: 200 }, (_, i) => ({ kind: 'stmt', indent: 1, text: `a1 += ${i + 1};` })),
      rawLines[6],
      rawLines[7],
    ];
    const expectedFullText = manyLines.map((l) => (l.kind === 'blank' ? '' : '    '.repeat(l.indent) + l.text)).join('\n');

    const query = {
      value: {
        pseudocode: expectedFullText,
        lines: manyLines,
      },
    };

    const ac = new AbortController();
    const view = createDecompilerProvenanceView(query, {
      text: (ja, _en) => ja,
      signal: ac.signal,
      cleanView: true,
      lineNotes: true,
    });

    // Default folded state
    assert.equal(view.code.classList.contains('fold-prelude'), true);
    assert.equal(view.code.classList.contains('show-prelude'), false);
    assert.equal(view.foldBar.hidden, false);
    assert.equal(view.foldBar.getAttribute('role'), 'button');
    assert.equal(view.foldBar.getAttribute('aria-expanded'), 'false');
    assert.equal(view.foldBar.tabIndex, 0);
    assert.match(view.foldBar.textContent, /関数前の定義（4 行）を表示/);

    // Copy completeness: even when folded, lineNotes=true, and chunked (>160 lines), getCompilableText() returns exact full text
    assert.equal(view.getCompilableText(), expectedFullText);

    // Keyboard Enter expands, Space collapses
    view.foldBar.dispatchEvent({ type: 'keydown', key: 'Enter' });
    assert.equal(view.code.classList.contains('show-prelude'), true);
    assert.equal(view.foldBar.getAttribute('aria-expanded'), 'true');
    assert.match(view.foldBar.textContent, /関数前の定義（4 行）をたたむ/);

    view.foldBar.dispatchEvent({ type: 'keydown', key: ' ' });
    assert.equal(view.code.classList.contains('show-prelude'), false);
    assert.equal(view.foldBar.getAttribute('aria-expanded'), 'false');

    // English i18n check
    const acEn = new AbortController();
    const viewEn = createDecompilerProvenanceView(query, {
      text: (_ja, en) => en,
      signal: acEn.signal,
      cleanView: false,
    });
    assert.match(viewEn.foldBar.textContent, /Show preamble definitions \(4 lines\)/);
    viewEn.foldBar.click();
    assert.match(viewEn.foldBar.textContent, /Hide preamble definitions \(4 lines\)/);
    assert.equal(viewEn.getCompilableText(), expectedFullText);

    ac.abort();
    acEn.abort();
    view.destroy();
    viewEn.destroy();
  } finally {
    restoreDom();
  }
});

test('i18n.js provides ja and en keys for preamble folding', () => {
  setLang('ja');
  assert.match(t('pseudo.preludeShow', { n: 14 }), /14 行/);
  assert.match(t('pseudo.preludeFoldClassic', { n: 14 }), /14 行/);
  setLang('en');
  assert.match(t('pseudo.preludeShow', { n: 14 }), /14 lines/);
  assert.match(t('pseudo.preludeFoldClassic', { n: 14 }), /14 preamble/);
  setLang('ja');
});

test('all copy paths in product-base.js, decompiler-provenance-sheet.js, and tools-base.js use compilable text rather than DOM textContent', () => {
  const sheetSrc = fs.readFileSync('js/ui/decompiler-provenance-sheet.js', 'utf8');
  assert.match(sheetSrc, /view\.getCompilableText\(/);
  assert.doesNotMatch(sheetSrc, /copyText\(\s*view\.code\.textContent/);

  const productSrc = fs.readFileSync('js/ui/product-base.js', 'utf8');
  assert.match(productSrc, /provenanceViewRef\?\.getCompilableText/);
  assert.match(productSrc, /copyText\(\s*fallbackRawText/);

  const toolsSrc = fs.readFileSync('js/tools-base.js', 'utf8');
  assert.match(toolsSrc, /copyText\(\s*decompiledText\(out\)/);
  assert.match(toolsSrc, /pseudo\.preludeFoldClassic/);
  assert.match(toolsSrc, /aria-expanded/);
});
