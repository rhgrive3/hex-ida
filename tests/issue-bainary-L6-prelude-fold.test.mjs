import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { createDecompilerProvenanceView, preludeLength } from '../js/ui/decompiler-provenance.js';

function makeStubDoc() {
  const makeEl = (tag) => {
    const classes = new Set();
    const attrs = new Map();
    const listeners = new Map();
    const el = {
      tagName: String(tag || '').toUpperCase(),
      children: [],
      style: {},
      dataset: {},
      hidden: false,
      tabIndex: 0,
      id: '',
      title: '',
      type: '',
      _text: '',
      classList: {
        add: (...c) => c.forEach((x) => classes.add(x)),
        remove: (...c) => c.forEach((x) => classes.delete(x)),
        toggle: (c, force) => {
          const on = force === undefined ? !classes.has(c) : Boolean(force);
          if (on) classes.add(c);
          else classes.delete(c);
          return on;
        },
        contains: (c) => classes.has(c),
      },
      set className(v) {
        classes.clear();
        String(v || '').split(/\s+/).filter(Boolean).forEach((x) => classes.add(x));
      },
      get className() {
        return [...classes].join(' ');
      },
      setAttribute: (k, v) => attrs.set(k, String(v)),
      getAttribute: (k) => attrs.get(k) ?? null,
      addEventListener: (ev, fn) => {
        if (!listeners.has(ev)) listeners.set(ev, []);
        listeners.get(ev).push(fn);
      },
      dispatchEvent: (ev) => {
        for (const fn of listeners.get(ev.type) || []) fn(ev);
      },
      append: (...nodes) => {
        for (const n of nodes) {
          if (typeof n === 'string') el.children.push({ textContent: n });
          else if (n) el.children.push(n);
        }
      },
      replaceChildren: (...nodes) => {
        el.children = [];
        el.append(...nodes);
      },
      querySelectorAll: (sel) => {
        const cls = sel.startsWith('.') ? sel.slice(1) : sel;
        const out = [];
        const walk = (node) => {
          if (!node || typeof node !== 'object') return;
          if (node.classList?.contains?.(cls)) out.push(node);
          for (const c of node.children || []) walk(c);
        };
        walk(el);
        return out;
      },
      set textContent(v) { el._text = String(v ?? ''); },
      get textContent() {
        if (el.children.length === 0) return el._text;
        return el.children.map((c) => c.textContent ?? '').join('');
      },
    };
    return el;
  };
  return {
    createElement: makeEl,
    createTextNode: (t) => ({ textContent: String(t ?? '') }),
    createDocumentFragment: () => makeEl('fragment'),
  };
}

test('preludeLength folds object-array lines without kind="sig" and multiline static buffers', () => {
  const lines = [
    { kind: 'stmt', text: 'typedef __UINT64_TYPE__ uint64;' },
    { kind: 'stmt', text: 'extern uint64 sub_1000(uint64);' },
    { kind: 'stmt', text: 'static uint8_t __hex_global_1_buf[4] = {' },
    { kind: 'stmt', text: '  0x01, 0x02, 0x03, 0x04' },
    { kind: 'stmt', text: '};' },
    { kind: 'blank', text: '' },
    { kind: 'stmt', text: 'uint64 sub_2000(uint64 a1)' },
    { kind: 'ctrl', text: '{' },
    { kind: 'stmt', text: '    return a1;' },
    { kind: 'ctrl', text: '}' },
  ];
  assert.equal(preludeLength(lines), 6);
});

test('createDecompilerProvenanceView folds prelude by default even on fallback output without kind="sig" while Copy keeps full text', () => {
  const prevDoc = globalThis.document;
  globalThis.document = makeStubDoc();
  try {
    const query = {
      value: {
        semantic: false,
        legacyFallback: true,
        lines: [
          { kind: 'stmt', text: 'typedef __UINT64_TYPE__ uint64;' },
          { kind: 'stmt', text: 'extern uint64 helper_fn(void);' },
          { kind: 'blank', text: '' },
          { kind: 'stmt', text: 'uint64 fallback_fn(uint64 a1)' },
          { kind: 'ctrl', text: '{' },
          { kind: 'stmt', text: '    return a1;' },
          { kind: 'ctrl', text: '}' },
        ],
      },
    };
    const view = createDecompilerProvenanceView(query, { cleanView: false, idaStyle: false });
    assert.equal(view.code.classList.contains('fold-prelude'), true);
    assert.equal(view.code.classList.contains('show-prelude'), false);
    const preludeRows = view.code.querySelectorAll('.prelude');
    assert.equal(preludeRows.length, 3);
    const compilable = view.getCompilableText();
    assert.match(compilable, /typedef __UINT64_TYPE__ uint64;/);
    assert.match(compilable, /uint64 fallback_fn\(uint64 a1\)/);
  } finally {
    globalThis.document = prevDoc;
  }
});

test('DECOMPILE_WARNING_TEXT in product-base.js formats reason and scope for fallback warnings', () => {
  const src = fs.readFileSync(path.resolve('js/ui/product-base.js'), 'utf8');
  assert.match(src, /detached exception regions/);
  assert.match(src, /disconnected or indirect targets/);
  assert.match(src, /関数全体を簡易版の逆コンパイラ/);
  assert.match(src, /一部のみ簡易版へ切り替え/);
});

test('#10170: the unproven arguments warning also covers calls printed with inferred registers', () => {
  const src = fs.readFileSync(path.resolve('js/ui/product-base.js'), 'utf8');
  const warning = src.split('\n').find(line => line.includes('/^unknown-call-arguments$/'));
  assert.match(warning, /推定/);
  assert.match(warning, /inferred/);
  assert.doesNotMatch(warning, /arguments unknown/);
});

test('REG-10194-TAIL: the BR can be present while the forwarded return is unproven', () => {
  const src = fs.readFileSync(path.resolve('js/ui/product-base.js'), 'utf8');
  const warning = src.split('\n').find(line => line.includes('/^dropped-tail-call$/'));
  assert.match(warning, /戻り値/);
  assert.match(warning, /return value/);
  assert.doesNotMatch(warning, /省かれています|is missing/);
});
