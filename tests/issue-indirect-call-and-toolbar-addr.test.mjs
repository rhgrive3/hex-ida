import test from 'node:test';
import assert from 'node:assert/strict';
import { idaStyleLines } from '../js/decompiler/ida-style.js';
import { createDecompilerProvenanceView } from '../js/ui/decompiler-provenance.js';

class MockElement {
  constructor(tag) {
    this.tagName = tag.toUpperCase();
    this.children = [];
    this.attributes = {};
    this.events = {};
    this.value = '';
    this.hidden = false;
    const classes = new Set();
    this._classes = classes;
    this.classList = {
      add: (...ns) => ns.forEach((n) => classes.add(n)),
      remove: (...ns) => ns.forEach((n) => classes.delete(n)),
      toggle: (n, on) => { if (on) classes.add(n); else classes.delete(n); },
      contains: (n) => classes.has(n),
    };
  }
  get className() { return [...this._classes].join(' '); }
  set className(v) {
    this._classes.clear();
    for (const part of String(v || '').split(/\s+/).filter(Boolean)) this._classes.add(part);
  }
  set textContent(v) { this.content = String(v); this.children = []; }
  get textContent() { return (this.content ?? '') + this.children.map((c) => c.textContent).join(''); }
  append(...ns) { this.children.push(...ns); }
  prepend(...ns) { this.children.unshift(...ns); }
  replaceChildren(...ns) { this.content = ''; this.children = ns; }
  setAttribute(k, v) { this.attributes[k] = String(v); }
  getAttribute(k) { return this.attributes[k] ?? null; }
  removeAttribute(k) { delete this.attributes[k]; }
  addEventListener(name, fn) { (this.events[name] ??= []).push(fn); }
  removeEventListener(name, fn) {
    const list = this.events[name];
    if (list) this.events[name] = list.filter((f) => f !== fn);
  }
  contains(node) {
    if (node === this) return true;
    return this.children.some((c) => typeof c?.contains === 'function' && c.contains(node));
  }
  matches(sel) {
    const parts = sel.split('.').filter(Boolean);
    return parts.every((cls) => this._classes.has(cls));
  }
  querySelector(sel) {
    for (const c of this.children) {
      if (typeof c?.matches === 'function' && c.matches(sel)) return c;
      const hit = typeof c?.querySelector === 'function' ? c.querySelector(sel) : null;
      if (hit) return hit;
    }
    return null;
  }
  querySelectorAll(sel) {
    const out = [];
    for (const c of this.children) {
      if (typeof c?.matches === 'function' && c.matches(sel)) out.push(c);
      if (typeof c?.querySelectorAll === 'function') out.push(...c.querySelectorAll(sel));
    }
    return out;
  }
  click() {
    for (const fn of this.events.click ?? []) fn({ preventDefault() {}, stopPropagation() {}, target: this });
  }
  focus() {}
  scrollIntoView() {}
}

function withMockDom(fn) {
  const prevDoc = globalThis.document;
  globalThis.document = {
    createElement: (tag) => new MockElement(tag),
    addEventListener() {},
    removeEventListener() {},
  };
  try {
    return fn();
  } finally {
    if (prevDoc === undefined) delete globalThis.document;
    else globalThis.document = prevDoc;
  }
}

test('idaStyleLines preserves indirect function-pointer call when its return value is unused', () => {
  const raw = [
    { kind: 'sig', indent: 0, text: 'uint64 sub_1001A5384(uint64 a1, double fa1)' },
    { kind: 'ctrl', indent: 0, text: '{' },
    { kind: 'decl', indent: 1, text: 'uint64 x0, x1, x8, x9, x21, x22;' },
    { kind: 'decl', indent: 1, text: 'double d8;' },
    { kind: 'stmt', indent: 1, text: 'x21 = a1;' },
    { kind: 'stmt', indent: 1, text: 'd8 = fa1;' },
    { kind: 'stmt', indent: 1, text: 'x0 = sub_100A131F8();' },
    { kind: 'stmt', indent: 1, text: 'x22 = x0;' },
    { kind: 'stmt', indent: 1, text: 'x8 = *(uint64 *)(uintptr_t)x21;' },
    { kind: 'stmt', indent: 1, text: 'x8 = *(uint64 *)(uintptr_t)(x8 + 24);' },
    { kind: 'stmt', indent: 1, text: 'x0 = x21;' },
    { kind: 'stmt', indent: 1, text: 'x0 = ((uint64 (*)(uint64))(uintptr_t)x8)(x0);' },
    { kind: 'stmt', indent: 1, text: 'x8 = x0;' },
    { kind: 'stmt', indent: 1, text: 'x9 = (uint32_t)(int64_t)d8;' },
    { kind: 'stmt', indent: 1, text: 'x0 = x22 + 0xA28;' },
    { kind: 'stmt', indent: 1, text: 'x1 = (uint32_t)(x8 + x9);' },
    { kind: 'stmt', indent: 1, text: 'sub_1001A5E90(x0);' },
    { kind: 'ctrl', indent: 1, text: 'return 0;' },
    { kind: 'ctrl', indent: 0, text: '}' },
  ];

  const out = idaStyleLines(raw, { hideCompilePrelude: false });
  const text = out.lines.map((l) => l.text).join('\n');
  assert.match(text, /\(\(unsigned __int64 \(\*\)\(unsigned __int64\)\)/, 'indirect call must not be dropped as dead pure expression');
  assert.match(text, /sub_1001A5E90\(/, 'direct call should remain intact');
});

test('createDecompilerProvenanceView renders selected line address pill immediately left of More menu', () => {
  withMockDom(() => {
    const navigated = [];
    const query = {
      snapshotId: 'snap-1',
      value: {
        lines: [
          { kind: 'sig', indent: 0, text: 'uint64 sub_1001A5384(void)' },
          { kind: 'ctrl', indent: 0, text: '{' },
          { kind: 'stmt', indent: 1, text: 'sub_1001A5FA4(v1, v2);', addr: 0x1001a5ad4n, source: { addresses: [0x1001a5ad4n, 0x1001a5ad8n] } },
          { kind: 'ctrl', indent: 0, text: '}' },
        ],
      },
    };
    const view = createDecompilerProvenanceView(query, {
      cleanView: false,
      currentSnapshot: async () => ({ snapshotId: 'snap-1' }),
      onNavigate: (addr) => navigated.push(addr),
    });

    const toolbar = view.root.querySelector('.ui-code-toolbar');
    const addrWrap = toolbar.querySelector('.ui-toolbar-addr');
    const viewMenu = toolbar.querySelector('.ui-view-menu');
    assert.ok(addrWrap, 'toolbar address container should exist');
    assert.ok(viewMenu, 'More menu should exist');
    assert.equal(addrWrap.hidden, true, 'toolbar address pill starts hidden before selection');
    assert.equal(toolbar.children.indexOf(addrWrap) + 1, toolbar.children.indexOf(viewMenu), 'toolbar address container sits immediately left of More menu');

    const lineRow = view.code.querySelector('.ui-pseudocode-line.has-source');
    assert.ok(lineRow, 'fallback source-mapped line should be clickable');
    lineRow.click();

    assert.equal(addrWrap.hidden, false, 'toolbar address pill becomes visible on line click');
    const chip = addrWrap.querySelector('.ui-toolbar-addr-chip');
    assert.ok(chip, 'toolbar address chip button should render');
    assert.equal(chip.getAttribute('data-addr'), '0x1001A5AD4');
    assert.match(chip.textContent, /0x1001A5AD4/);
    assert.match(chip.textContent, /\+1/);

    chip.click();
    assert.deepEqual(navigated, [0x1001a5ad4n], 'clicking toolbar address chip navigates to the selected instruction address');
    view.destroy();
  });
});
