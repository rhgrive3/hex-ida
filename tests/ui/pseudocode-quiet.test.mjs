// Pseudo-C noise that carries no information, and the one place where silence
// is misleading: a function whose only instruction is `ret`.
import assert from 'node:assert/strict';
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

const { createDecompilerProvenanceView, preludeLength, findSignatureLineIndex } = await import('../../js/ui/decompiler-provenance.js');
const { buildSemanticModel } = await import('../../js/blocks.js');
const { decompile } = await import('../../js/decompile.js');
const { DECOMPILE_PUBLIC_FIELDS } = await import('../../js/analysis/query/app-adapter.js');
const { idaStyleLines } = await import('../../js/decompiler/ida-style.js');

const line = (text, kind = 'stmt') => ({ kind, indent: 0, text });
const fn = (sig, body) => [line(sig, 'sig'), line('{', 'ctrl'), ...body.map(t => line(t)), line('}', 'ctrl')];
function shown(value, check, options = {}) {
  const restore = installFakeDom();
  const view = createDecompilerProvenanceView({ value }, { cleanView: false, idaStyle: false, lineNotes: false, ...options });
  try { return check(view); } finally { view.destroy(); restore(); }
}
const rowsOf = view => view.code.querySelectorAll('.ui-pseudocode-line').map(row => row.textContent.replace(/\n$/, '').trim());

function fromWords(words) {
  const base = 0x10056a320n;
  const name = { 0xd65f03c0: ['ret', ''], 0xd65f0bff: ['retaa', ''], 0xd65f0fff: ['retab', ''], 0xd65f00a0: ['ret', 'x5'], 0xb4000000: ['cbz', 'x0, 0x10056a320'], 0xd503201f: ['nop', ''], 0xd2800000: ['mov', 'x0, #0'] };
  const rows = words.map((word, row) => ({ row, address: base + BigInt(row * 4), mn: name[word][0], ops: name[word][1], word }));
  const rowOfAddress = a => (a >= base && a < base + BigInt(words.length * 4) ? Number((a - base) / 4n) : -1);
  const model = buildSemanticModel(rows, { startRow: 0, endRow: rows.length - 1, rowOfAddress });
  return decompile(model, { rowOfAddress, addr: base });
}

test('REG-RET-ONLY-BODY: only a plain return instruction is reported as one', () => {
  for (const word of [0xd65f03c0, 0xd65f0bff, 0xd65f0fff]) assert.equal(fromWords([word]).returnsImmediately, true, word.toString(16));
  // jumps elsewhere; may loop for ever; two instructions; sets a result
  for (const words of [[0xd65f00a0], [0xb4000000, 0xd65f03c0], [0xd503201f, 0xd65f03c0], [0xd2800000, 0xd65f03c0]]) {
    assert.notEqual(fromWords(words).returnsImmediately, true, words.map(w => w.toString(16)).join(' '));
  }
  assert.ok(DECOMPILE_PUBLIC_FIELDS.includes('returnsImmediately'), 'the fact must reach the screen');
});

test('REG-RET-ONLY-BODY: the view says why the body is empty, and Copy keeps the C', () => {
  const lines = fn('void f(uint64_t a1)', []);
  shown({ lines, returnsImmediately: true }, view => {
    const note = view.code.querySelectorAll('.is-body-note');
    assert.equal(note.length, 1);
    assert.match(note[0].textContent, /ret/);
    const rows = rowsOf(view);
    assert.equal(rows.indexOf(note[0].textContent.trim()), rows.indexOf('}') - 1);
    assert.doesNotMatch(view.getCompilableText(), /ret/);
  });
  // Nothing is claimed without the engine's fact, or over a body with text.
  shown({ lines }, view => assert.equal(view.code.querySelectorAll('.is-body-note').length, 0));
  shown({ lines: fn('uint64_t f(uint64_t a1)', ['return a1;']), returnsImmediately: true },
    view => assert.equal(view.code.querySelectorAll('.is-body-note').length, 0));
});

const SAVE_DECL = "extern void __hex_save_entry_registers(uint64_t *slots, const char *registers); // stores the listed registers' values at entry";
const FRAME = ['struct stack_frame {', 'unsigned __int8 local_e0[8];', 'unsigned int local_d8;', 'unsigned __int8 gap_d4[12];',
  'unsigned __int64 * local_c8;', 'double local_b0;', 'void* local_a8, local_a0;', 'unsigned __int64 saved_regs[10];', '} frame;'];
const SAVE = '__hex_save_entry_registers(frame.saved_regs, "d9 d8 x24 x23 x22 x21 x20 x19 x29 x30");';

test('REG-FRAME-FIELD-TYPES / REG-FRAME-SETUP-ORDER: a frame of pointers and its setup fold, effects stay out', () => {
  const folded = (setup, known = SAVE_DECL) => shown({ lines: [line(known, 'decl'), ...fn('void sub_1009CBEC4(void* a1)', [
    ...Array.from({ length: 8 }, (_, i) => `uint64_t v${i};`), ...FRAME, ...setup, 'work(v1);'])] }, view => {
    assert.equal(view.code.textContent, view.getCompilableText(), 'folding hides rows, it does not remove them');
    return view.code.querySelector('.ui-local-decls').textContent;
  });
  for (const setup of [
    ['t2 = frame.local_e0;', SAVE],
    [SAVE, 'v10 = frame.saved_regs + 10;', 'v1 = frame.local_e0;'],
    ['uint32_t t_3194;', 'v1 = frame.local_e0;', SAVE],
    ['t3 = frame.local_e0;', 'hex_s_7c583513 *s_t3 = t3;', SAVE],
    ['uint64_t in_x19 = __hex_entry_register(19);', SAVE, 'frame.local_c8 = a1;'],
  ]) {
    const text = folded(setup);
    assert.match(text, /gap_d4/);
    for (const row of setup) assert.ok(text.includes(row), row);
    assert.doesNotMatch(text, /work/);
  }
  // REG-FRAME-SAVE-DECLARATION: the formatter may replace the declaration by its helper note.
  assert.ok(folded([SAVE], '// helper functions shown on their own pages: __hex_a64_load_q, __hex_a64_store_q').includes(SAVE));
  assert.ok(!folded([SAVE], '// helper functions shown on their own pages: push').includes(SAVE));
  for (const effect of ['frame.local_d8 = work();', 'v1 = *frame.local_c8;', 'frame.local_c8 = **(uint64_t**)___stack_chk_guard;', 'v1 = frame.local_e0[work()];', SAVE]) {
    const text = folded([SAVE, effect, 'v2 = frame.local_e0;']);
    assert.ok(!text.includes('v2 = frame.local_e0;'), `${effect} must end the fold`);
    assert.equal(text.split(effect).length - 1, effect === SAVE ? 1 : 0, effect);
  }
});

test('REG-HELPER-BODY-PRELUDE: engine helpers with a body of their own rows stay in the folded definitions', () => {
  const helper = ['static inline unsigned __int128 __hex_a64_load_q(const void* p) {',
    '    unsigned __int128 v; __builtin_memcpy(&v, p, 16); return v;', '}'];
  const lines = [...helper.map(t => line(t, 'decl')), line('extern unsigned char unk_101EEF050[];', 'decl'), ...fn('void f(void* a1)', ['work(a1);'])];
  assert.equal(preludeLength(lines), 4);
  assert.equal(findSignatureLineIndex(lines), 4);
  // A user function, or a helper with no function behind it, is never folded away.
  assert.equal(preludeLength([line('static int mine(int a) {'), line('return a;'), line('}'), ...fn('void f(void)', [])]), 0);
  assert.equal(preludeLength(helper.map(t => line(t))), 0);
});

test('REG-HELPER-BRACE-ROW: a helper whose brace is a row of its own stays in the folded definitions', () => {
  const helper = ['static inline uint64_t __hex_a64_fp_to_int(double x, unsigned bits, unsigned sign, unsigned mode)', '{',
    '    if (x != x) {', '        return 0;', '    }', '    return (uint64_t)x;', '}'];
  const lines = [...helper.map(t => line(t, 'decl')), line('extern unsigned char unk_1012D872E[];', 'decl'), ...fn('void f(void* a1)', ['work(a1);'])];
  assert.equal(preludeLength(lines), 8);
  assert.equal(findSignatureLineIndex(lines), 8);
  assert.equal(preludeLength(helper.map(t => line(t))), 0, 'alone, it is the code');
  assert.equal(preludeLength([line('static int mine(int a)'), line('{'), line('return a;'), line('}'), ...fn('void f(void)', [])]), 0);
});

const NOTE = '/* unresolved X8 indirect result */';
test('REG-REPEATED-LOSS-NOTE: a repeated gap is shortened but marked at every call', () => {
  const lines = fn('void f(uint64_t a1)', [`g(a1 ${NOTE});`, `h(a1 ${NOTE});`, 'k(a1 /* unresolved SIMD argument */);', `m(a1 ${NOTE});`]);
  shown({ lines }, view => {
    const notes = view.code.querySelectorAll('.tok-cmt').filter(n => n.textContent.includes('unresolved'));
    assert.equal(notes.length, 4);
    const again = notes.map(n => n.classList.contains('tok-note-again'));
    assert.deepEqual(again, [false, true, false, true]);
    for (const n of notes.filter(n => n.classList.contains('tok-note-again'))) {
      assert.equal(n.getAttribute('data-short'), '/* X8? */');
      assert.equal(n.title, NOTE);
    }
    assert.equal(view.code.textContent.split(NOTE).length - 1, 3, 'Find and selection keep the full note');
    assert.equal(view.getCompilableText().split(NOTE).length - 1, 3);
  });
});

test('REG-DECLINED-CASTS: a function too large to format loses only redundant casts', () => {
  const body = ['uint8_t* v190;', 'uint32_t v37;', 'uint64_t v2;', 'int32_t v3;',
    'v37 = (uint32_t)((uint32_t)(uint8_t)v190[19] != 0);',
    'v2 = (uint64_t)(uint32_t)v2;', 'v37 = (uint32_t)v3 >> 2;', 'v2 = (uint64_t)(uint32_t)v99;',
    `g((uint64_t)v2 ${NOTE});`, 'puts("(uint32_t)v37");'];
  const lines = fn('void sub_100461554(void* a1)', body);
  const value = { lines, warnings: ['wasm-style-skipped:work-budget'] };
  shown(value, view => {
    const rows = rowsOf(view);
    assert.equal(rows.filter(Boolean).length, lines.length, 'one row in, one row out');
    assert.ok(rows.includes('v37 = v190[19] != 0;'), rows.join('\n'));
    // These change the value, or their operand type is unknown.
    for (const kept of ['v2 = (uint32_t)v2;', 'v37 = (uint32_t)v3 >> 2;', 'v2 = (uint64_t)(uint32_t)v99;', 'puts("(uint32_t)v37");']) assert.ok(rows.includes(kept), `${kept}\n${rows.join('\n')}`);
    assert.equal(rows.filter(r => r.includes(NOTE)).length, 1);
    assert.ok(view.getCompilableText().includes(body[4]), 'Copy keeps the engine output');
  }, { cleanView: true });
  // A name with two types is unknown, and an engine that stopped is not asked again.
  shown({ ...value, lines: fn('void f(void)', ['uint8_t* v190;', 'uint64_t* v190;', 'uint32_t v37;', body[4]]) },
    view => assert.ok(rowsOf(view).some(r => r.includes('(uint8_t)v190[19]')), rowsOf(view).join('\n')), { cleanView: true });
  shown({ lines, warnings: ['wasm-style-skipped:engine-error'] }, view => assert.ok(rowsOf(view).includes(body[4])), { cleanView: true });
});

test('REG-DECLINED-CASTS: a body that the whole pass formats is untouched by the fallback', () => {
  const lines = fn('uint64_t f(uint32_t a1)', ['uint32_t v1;', 'v1 = (uint32_t)a1 + 1;', 'return v1;']);
  const pass = idaStyleLines(lines, { hideCompilePrelude: false });
  assert.equal(pass.styleSkipped ?? null, null);
  shown({ lines }, view => assert.deepEqual(rowsOf(view).filter(Boolean), pass.lines.map(l => l.text.trim()).filter(Boolean)), { cleanView: true, idaStyle: true });
});

test('REG-PSEUDO-GROUPS: separate changes in control flow without padding every statement', () => {
  const body = [
    '    a = load();', '    b = a + 1;', '    if (b)', '    {', '        use(b);',
    '    }', '    else', '    {', '        return 0;', '    }', '    save(b);',
    '', '    switch (a)', '    {', '    case 0:', '    case 1:', '        break;',
    '    default:', '        break;', '    }', '    return b;',
  ];
  const lines = fn('int f(void)', body);
  shown({ lines }, view => {
    const rows = view.code.querySelectorAll('.ui-pseudocode-line');
    assert.deepEqual(rows.filter(r => r.classList.contains('is-group-start')).map(r => r.textContent.trim()),
      ['if (b)', 'save(b);', 'default:', 'return b;']);
    assert.equal(rows.length, lines.length);
    assert.equal(view.code.textContent, lines.map(l => l.text).join('\n'));
    assert.equal(view.getCompilableText(), view.code.textContent);
  });
  shown({ lines: fn('void f(void)', [
    '    run();', '    /* note', '    if (comment)', '    */', '    do', '    {',
    '        work();', '    }', '    while (more);', '    if (ok)', '        if (ready)', '            done();',
  ]) }, view => {
    assert.deepEqual(view.code.querySelectorAll('.is-group-start').map(r => r.textContent.trim()), ['if (ok)']);
  });
});

test('REG-READER-KEYWORDS: the return warning stays a comment and grouped let is not a call', () => {
  const lines = fn('/* unresolved GP/FP return */ uint64_t f(uint64_t a1)', [
    '    uint32_t x, y, z;', '    struct stack_frame {', '        void * local_c8;', '    } frame;', '    return a1;',
  ]);
  shown({ lines }, view => {
    view.viewMenuItems().find(item => item.label === 'JS風に読む').action();
    assert.deepEqual(view.code.querySelectorAll('.tok-cmt').map(n => n.textContent), ['/* unresolved GP/FP return */']);
    assert.deepEqual(view.code.querySelectorAll('.tok-kw').map(n => n.textContent), ['function', 'let', 'type', 'let', 'return']);
    assert.deepEqual(view.code.querySelectorAll('.tok-fn').map(n => n.textContent), ['f']);
    assert.ok(view.code.querySelectorAll('.tok-type').some(n => n.textContent === 'Pointer'));
  }, { hostViewMenu: true, text: ja => ja });
});
