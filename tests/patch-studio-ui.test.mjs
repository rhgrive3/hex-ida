// Patch Studio UI — editor live preview, one-tap actions, re-editing a patch,
// hex mode, the patch manager (enable / disable) and menu / shortcut helpers.
import test from 'node:test';
import assert from 'node:assert/strict';

import { PatchSet, patchedInstructionDisplay } from '../js/patch.js';
import { setLang } from '../js/i18n.js';
import { App } from '../js/app.js';
import { TypeTransactionManager } from '../js/analysis/types/core/type-transaction.js';

class ClassList {
  constructor(owner) { this.owner = owner; this.set = new Set(); }
  add(...xs) { for (const x of xs) if (x) this.set.add(x); }
  remove(...xs) { for (const x of xs) this.set.delete(x); }
  contains(x) { return this.set.has(x); }
  toggle(x, force) { const on = force === undefined ? !this.set.has(x) : !!force; if (on) this.set.add(x); else this.set.delete(x); return on; }
}

class Node {
  constructor(tag) {
    this.tagName = String(tag).toUpperCase();
    this.children = [];
    this.parentNode = null;
    this.classList = new ClassList(this);
    this.attributes = new Map();
    this.dataset = {};
    this.style = {};
    this.listeners = new Map();
    this._text = '';
    this.value = '';
    this.disabled = false;
  }
  get className() { return [...this.classList.set].join(' '); }
  set className(v) { this.classList = new ClassList(this); for (const p of String(v || '').split(/\s+/).filter(Boolean)) this.classList.add(p); }
  get textContent() { return this._text + this.children.map((c) => c.textContent).join(''); }
  set textContent(v) { this._text = v == null ? '' : String(v); for (const c of this.children) c.parentNode = null; this.children = []; }
  get isConnected() { let n = this; while (n) { if (n === globalThis.document?.body) return true; n = n.parentNode; } return false; }
  get firstChild() { return this.children[0] || null; }
  get childNodes() { return this.children; }
  get childElementCount() { return this.children.length; }
  append(...nodes) { for (const n of nodes) { if (n == null) continue; if (typeof n === 'string') { const t = new Node('#text'); t._text = n; this.append(t); continue; } if (n.parentNode) n.remove(); n.parentNode = this; this.children.push(n); } }
  appendChild(n) { this.append(n); return n; }
  prepend(...nodes) { for (const n of nodes.reverse()) { if (n.parentNode) n.remove(); n.parentNode = this; this.children.unshift(n); } }
  replaceChildren(...nodes) { for (const c of this.children) c.parentNode = null; this.children = []; this._text = ''; this.append(...nodes); }
  remove() { if (!this.parentNode) return; const i = this.parentNode.children.indexOf(this); if (i >= 0) this.parentNode.children.splice(i, 1); this.parentNode = null; }
  setAttribute(k, v) { this.attributes.set(k, String(v)); }
  getAttribute(k) { return this.attributes.has(k) ? this.attributes.get(k) : null; }
  removeAttribute(k) { this.attributes.delete(k); }
  addEventListener(type, fn) { if (!this.listeners.has(type)) this.listeners.set(type, []); this.listeners.get(type).push(fn); }
  removeEventListener(type, fn) { const l = this.listeners.get(type) || []; const i = l.indexOf(fn); if (i >= 0) l.splice(i, 1); }
  dispatchEvent(ev) { const e = { preventDefault() {}, stopPropagation() {}, target: this, currentTarget: this, ...ev }; for (const fn of [...(this.listeners.get(e.type) || [])]) fn(e); return true; }
  click() { this.dispatchEvent({ type: 'click' }); }
  focus() {} blur() {} select() {}
  matches(sel) {
    if (sel.startsWith('.')) return sel.slice(1).split('.').every((c) => this.classList.contains(c));
    return this.tagName.toLowerCase() === sel.toLowerCase();
  }
  closest(sel) { let n = this; while (n && n.matches) { if (n.matches(sel)) return n; n = n.parentNode; } return null; }
  querySelectorAll(sel) {
    const plain = sel.split(':')[0].split(',')[0].trim();
    const out = [];
    const walk = (n) => { for (const c of n.children) { if (c.matches(plain)) out.push(c); walk(c); } };
    walk(this);
    return out;
  }
  querySelector(sel) { return this.querySelectorAll(sel)[0] || null; }
  getBoundingClientRect() { return { left: 0, top: 0, width: 100, height: 20, right: 100, bottom: 20 }; }
}

function installDom() {
  const prev = { document: globalThis.document, window: globalThis.window, raf: globalThis.requestAnimationFrame };
  const html = new Node('html');
  const body = new Node('body');
  const overlays = new Node('div'); overlays.id = 'overlays';
  const toasts = new Node('div'); toasts.id = 'toasts';
  body.append(overlays, toasts);
  html.append(body);
  globalThis.document = {
    documentElement: html, body, activeElement: null,
    createElement: (t) => new Node(t),
    createTextNode: (t) => { const n = new Node('#text'); n._text = String(t); return n; },
    createDocumentFragment: () => new Node('#fragment'),
    getElementById: (id) => (id === 'overlays' ? overlays : id === 'toasts' ? toasts : null),
    querySelector: (s) => html.querySelector(s),
    querySelectorAll: (s) => html.querySelectorAll(s),
    addEventListener() {}, removeEventListener() {}, dispatchEvent() { return true; },
  };
  globalThis.window = { innerWidth: 1024, innerHeight: 768, addEventListener() {}, removeEventListener() {}, visualViewport: null };
  globalThis.requestAnimationFrame = () => 0;
  return { overlays, restore() { globalThis.document = prev.document; globalThis.window = prev.window; globalThis.requestAnimationFrame = prev.raf; } };
}

const tick = (ms = 0) => new Promise((r) => setTimeout(r, ms));

function makeApp() {
  // __text at 0x1000 (file +0x1000), 0x40 bytes
  const region = { id: 'text', name: '__text', vmAddr: 0x1000n, size: 0x40n, fileOffset: 0x1000n, exec: true };
  const program = new Map([
    [0x1000n, ['b.eq', '#0x1010', [0x40, 0x00, 0x00, 0x54]]],
    [0x1004n, ['bl', '#0x2000', [0xff, 0x03, 0x00, 0x94]]],
    [0x1008n, ['mov', 'w0, #0', [0x00, 0x00, 0x80, 0x52]]],
    [0x100cn, ['ret', '', [0xc0, 0x03, 0x5f, 0xd6]]],
  ]);
  const byteAt = (a) => { const base = a & ~3n; const e = program.get(base); return e ? e[2][Number(a - base)] : 0; };
  const state = { architecture: 'arm64', sliceIndex: 0, file: { size: 0x4000, name: 'App' }, patches: 0 };
  const undo = [];
  const app = {
    backend: {
      gen: 1,
      readAt: async (addr, len) => ({ found: true, bytes: Uint8Array.from({ length: len }, (_, i) => byteAt(BigInt(addr) + BigInt(i))) }),
      disassembleAt: async (addr) => {
        const e = program.get(BigInt(addr));
        return { instructions: e ? [{ address: BigInt(addr), mnemonic: e[0], opStr: e[1] }] : [] };
      },
    },
    store: { get: (k) => state[k], set: (p) => Object.assign(state, p) },
    executableRegionFor: (a) => (a >= region.vmAddr && a < region.vmAddr + region.size ? region : null),
    patches: new PatchSet(),
    symbols: { functionAt: () => ({ start: 0x1000n, end: 0x1010n }), label: () => '_check', names: ['_check'], addrs: [0x1000n] },
    recordUndo: (e) => { undo.push(e); return true; },
  };
  return { app, state, undo };
}

const sheetsText = () => globalThis.document.body.textContent;
const visibleSheet = (overlays) => overlays.querySelectorAll('.sheet').at(-1);

test('editor: one-tap Invert branch stages the inverted condition with display lines', async () => {
  const env = installDom();
  setLang('en');
  try {
    const { showPatchEditor } = await import('../js/tools-base.js');
    const { app, undo } = makeApp();
    await showPatchEditor(app, 0x1000n, { mnemonic: 'b.eq', operands: '#0x1010', address: 0x1000n });
    const sheet = visibleSheet(env.overlays);
    const rows = sheet.querySelectorAll('.tappable');
    assert.match(rows[0].textContent, /Invert branch.*b\.ne 0x1010/s);
    assert.match(rows[1].textContent, /Always branch/);
    assert.match(rows[2].textContent, /Never branch \(nop\)/);
    rows[0].click();
    await tick(5);
    assert.equal(app.patches.size, 1);
    const p = app.patches.list()[0];
    assert.equal(p.offset, 0x1000n);
    assert.deepEqual([...p.before], [0x40, 0x00, 0x00, 0x54]);
    assert.deepEqual(p.lines, ['b.ne 0x1010']);
    assert.equal(patchedInstructionDisplay(app.patches, 0x1000n).mn, 'b.ne');
    assert.equal(undo.at(-1).type, 'patch');
  } finally { setLang('ja'); env.restore(); }
});

test('editor: typing shows a live before → after preview; Enter stages multi-line source', async () => {
  const env = installDom();
  setLang('en');
  try {
    const { showPatchEditor } = await import('../js/tools-base.js');
    const { app } = makeApp();
    await showPatchEditor(app, 0x1008n, { mnemonic: 'mov', operands: 'w0, #0', address: 0x1008n });
    const sheet = visibleSheet(env.overlays);
    const src = sheet.querySelector('textarea');
    assert.equal(src.value, 'mov w0, #0', 'editor is seeded with the current instruction');
    src.value = 'mov w0, #1 // force success\nret';
    src.dispatchEvent({ type: 'input' });
    await tick(5);
    const status = sheet.querySelector('.patch-status');
    assert.match(status.textContent, /2 instructions · 8 bytes/);
    const rows = sheet.querySelectorAll('.patch-row');
    assert.equal(rows.length, 3, 'header + 2 rows');
    assert.match(rows[1].textContent, /mov w0, #0.*mov w0, #1.*20 00 80 52/s);
    assert.match(rows[2].textContent, /ret.*ret.*C0 03 5F D6/s);
    // an error is shown inline and disables Apply
    src.value = 'mov w0, #1\nadd x0, x1, #0x1001';
    src.dispatchEvent({ type: 'input' });
    assert.match(sheet.querySelector('.patch-status').textContent, /^Instruction 2/);
    const apply = sheet.querySelectorAll('button').find((b) => /^Apply/.test(b.textContent));
    assert.equal(apply.disabled, true);
    src.value = 'mov w0, #1 // force success\nret';
    src.dispatchEvent({ type: 'input' });
    assert.equal(apply.disabled, false);
    src.dispatchEvent({ type: 'keydown', key: 'Enter', shiftKey: false });
    await tick(5);
    assert.equal(app.patches.size, 1);
    const p = app.patches.list()[0];
    assert.deepEqual(p.lines, ['mov w0, #1', 'ret']);
    assert.equal(p.text, 'mov w0, #1; ret');
    assert.equal(p.source, 'mov w0, #1 // force success\nret');
    assert.deepEqual([...p.before], [0x00, 0x00, 0x80, 0x52, 0xc0, 0x03, 0x5f, 0xd6]);
  } finally { setLang('ja'); env.restore(); }
});

test('editor: re-editing a patched address starts from its source and replaces it', async () => {
  const env = installDom();
  setLang('en');
  try {
    const { showPatchEditor } = await import('../js/tools-base.js');
    const { app } = makeApp();
    await showPatchEditor(app, 0x1008n, null);
    let sheet = visibleSheet(env.overlays);
    let src = sheet.querySelector('textarea');
    src.value = 'mov w0, #1\nret';
    src.dispatchEvent({ type: 'keydown', key: 'Enter' });
    await tick(5);
    assert.equal(app.patches.size, 1);

    await showPatchEditor(app, 0x1008n, { mnemonic: 'mov', operands: 'w0, #1', address: 0x1008n });
    sheet = visibleSheet(env.overlays);
    assert.match(sheet.textContent, /Active patch/);
    assert.match(sheet.textContent, /Current instruction.*mov w0, #0/s, 'current instruction is the original, not the patched text');
    src = sheet.querySelector('textarea');
    assert.equal(src.value, 'mov w0, #1\nret');
    src.value = 'mov w0, #2';
    src.dispatchEvent({ type: 'keydown', key: 'Enter' });
    await tick(5);
    assert.equal(app.patches.size, 1, 'the old patch is replaced, not rejected as overlapping');
    const p = app.patches.list()[0];
    assert.equal(p.after.length, 4);
    assert.deepEqual([...p.before], [0x00, 0x00, 0x80, 0x52], 'before stays the original file bytes');
  } finally { setLang('ja'); env.restore(); }
});

test('editor: hex mode converts the current candidate and accepts word-grouped bytes', async () => {
  const env = installDom();
  setLang('en');
  try {
    const { showPatchEditor } = await import('../js/tools-base.js');
    const { app } = makeApp();
    await showPatchEditor(app, 0x1008n, { mnemonic: 'mov', operands: 'w0, #0', address: 0x1008n });
    const sheet = visibleSheet(env.overlays);
    const src = sheet.querySelector('textarea');
    src.value = 'nop';
    src.dispatchEvent({ type: 'input' });
    sheet.querySelectorAll('button').find((b) => b.textContent === 'Hex').click();
    assert.equal(src.value, '1F 20 03 D5');
    src.value = '1F2003D5 C0035FD6';
    src.dispatchEvent({ type: 'input' });
    assert.match(sheet.querySelector('.patch-status').textContent, /2 instructions/);
    assert.match(sheet.querySelectorAll('.patch-row')[2].textContent, /ret/);
    src.dispatchEvent({ type: 'keydown', key: 'Enter' });
    await tick(5);
    assert.deepEqual([...app.patches.list()[0].after], [0x1f, 0x20, 0x03, 0xd5, 0xc0, 0x03, 0x5f, 0xd6]);
  } finally { setLang('ja'); env.restore(); }
});

test('manager: disable all / enable all keeps patches and changes what is active', async () => {
  const env = installDom();
  setLang('en');
  try {
    const { showPatches } = await import('../js/tools-base.js');
    const { app } = makeApp();
    app.patches.add(0x1008n, [0, 0, 0x80, 0x52], [0x1f, 0x20, 0x03, 0xd5], { addr: 0x1008n, text: 'nop' });
    showPatches(app, 0x1008n);
    let sheet = visibleSheet(env.overlays);
    assert.match(sheet.textContent, /Patches \(1, 1 enabled\)/);
    const buttons = () => visibleSheet(env.overlays).querySelectorAll('button').map((b) => b.textContent);
    assert.ok(buttons().indexOf('Patch here (0x00001008)') < buttons().indexOf('Export patched file (1)'), 'primary actions are grouped at the top');
    for (const label of ['Save patch file', 'Copy offset list', 'Load patch file', 'Clear all']) assert.ok(buttons().includes(label), label);
    visibleSheet(env.overlays).querySelectorAll('button').find((b) => b.textContent === 'Disable all (test original)').click();
    assert.equal(app.patches.size, 0);
    assert.equal(app.patches.totalSize, 1);
    sheet = visibleSheet(env.overlays);
    assert.match(sheet.textContent, /Patches \(1, 0 enabled\)/);
    assert.ok(!buttons().some((b) => /^Export patched file/.test(b)), 'nothing to export while all are off');
    sheet.querySelectorAll('button').find((b) => b.textContent === 'Enable all').click();
    assert.equal(app.patches.size, 1);
  } finally { setLang('ja'); env.restore(); }
});

test('menu / shortcut helpers: quickPatchAt and revertPatchAt', async () => {
  const env = installDom();
  setLang('en');
  try {
    const { quickPatchAt, revertPatchAt } = await import('../js/tools-base.js');
    const { app } = makeApp();
    assert.equal(await quickPatchAt(app, 0x1008n, 'invert'), false, 'invert refuses a non-branch');
    assert.equal(app.patches.size, 0);
    assert.equal(await quickPatchAt(app, 0x1000n, 'always'), true);
    assert.deepEqual(app.patches.list()[0].lines, ['b 0x1010']);
    assert.equal(await quickPatchAt(app, 0x1004n, 'nop'), true);
    assert.equal(app.patches.size, 2);
    assert.equal(revertPatchAt(app, 0x1000n), true);
    assert.equal(app.patches.size, 1);
    assert.equal(revertPatchAt(app, 0x1000n), false);
    app.store.set({ architecture: 'x86_64' });
    assert.equal(await quickPatchAt(app, 0x1004n, 'nop'), false, 'unsupported architectures fail closed');
  } finally { setLang('ja'); env.restore(); }
});

test('inline editor: type on the row, Enter stages and moves to the next row, Esc closes', async (t) => {
  const env = installDom();
  const prevRaf = globalThis.requestAnimationFrame;
  globalThis.requestAnimationFrame = (cb) => setTimeout(cb, 0);
  setLang('ja');
  try {
    const { openInlinePatch, inlinePatchOpen } = await import('../js/ui/inline-patch.js');
    const { stagePatchText } = await import('../js/tools-base.js');
    const { app } = makeApp();
    const rows = [0x1000n, 0x1004n, 0x1008n, 0x100cn];
    const rowsEl = new Node('div');
    // REG-INLINE-ROW-FRAMES: moving closes the old editor before the new
    // one opens after two frames. At 16 ms per frame a 30 ms sleep can
    // still see no input. Wait for a replacement, then check its value.
    const nextInput = (previous) => t.waitFor(() => {
      const current = rowsEl.querySelector('.inline-patch-input');
      assert.ok(current && current !== previous, 'navigation must open a new row editor');
      return current;
    }, { interval: 5, timeout: 2000 });
    const vp = new Node('div');
    globalThis.document.body.append(vp);
    vp.append(rowsEl);
    const pool = rows.map((_, i) => { const r = new Node('div'); r._row = i; r._top = i * 24; r._m = { offsetLeft: 120 }; rowsEl.append(r); return r; });
    const program = { 0: ['b.eq', '#0x1010'], 1: ['bl', '#0x2000'], 2: ['mov', 'w0, #0'], 3: ['ret', ''] };
    app.viewer = {
      mode: 'asm', rowH: 24, rowsEl, vp, pool,
      rowData: (row) => (rows[row] == null ? null : { address: rows[row], mnemonic: program[row][0], operands: program[row][1] }),
      select() {}, revealRow() {}, invalidate() {},
    };
    const hooks = { stage: (a, addr, text) => stagePatchText(a, addr, text), fallback: () => { throw new Error('fallback not expected'); } };
    for (const [row,key] of [[0,'ArrowUp'],[3,'ArrowDown']]) {
      assert.equal(await openInlinePatch(app,row,hooks),true);
      const boundaryInput=rowsEl.querySelector('.inline-patch-input');
      boundaryInput.value='draft';
      boundaryInput.dispatchEvent({type:'keydown',key});
      await tick(30);
      assert.equal(rowsEl.querySelector('.inline-patch-input'),boundaryInput);
      assert.equal(boundaryInput.value,'draft');
      assert.equal(inlinePatchOpen(),true);
    }
    assert.equal(await openInlinePatch(app, 2, hooks), true);
    let input = rowsEl.querySelector('.inline-patch-input');
    assert.equal(input.value, 'mov w0, #0', 'seeded with the current instruction');
    input.dispatchEvent({ type: 'keydown', key: 'ArrowUp' });
    input = await nextInput(input);
    assert.equal(input.value, 'bl #0x2000');
    input.dispatchEvent({ type: 'keydown', key: 'ArrowDown' });
    input = await nextInput(input);
    assert.equal(input.value, 'mov w0, #0');
    assert.equal(app.patches.size, 0, 'arrow navigation does not stage');
    input.value = 'cs';
    input.dispatchEvent({ type: 'input' });
    let hint = rowsEl.querySelector('.inline-patch-hint');
    assert.deepEqual(hint.querySelectorAll('button').map((b) => b.textContent).slice(0, 2), ['cset', 'csel'], 'common mnemonics first');
    input.dispatchEvent({ type: 'keydown', key: 'Tab' });
    assert.equal(input.value, 'cset ');
    input.value = 'cset w0, eq';
    input.dispatchEvent({ type: 'input' });
    assert.match(rowsEl.querySelector('.inline-patch-status').textContent, /✓ E0 17 9F 1A/);
    assert.match(rowsEl.querySelector('.inline-patch-hint').textContent, /等しいとき/, 'explains the new instruction in Japanese');
    input.dispatchEvent({ type: 'keydown', key: 'Enter' });
    input = await nextInput(input);
    assert.equal(app.patches.size, 1);
    assert.deepEqual(app.patches.list()[0].lines, ['cset w0, eq']);
    assert.equal(input.value, 'ret', 'Enter moves to the next row');
    input.value = 'add x0, x1, #0x1001';
    input.dispatchEvent({ type: 'input' });
    assert.equal(rowsEl.querySelector('.inline-patch-status').textContent, '✗');
    input.dispatchEvent({ type: 'keydown', key: 'Escape' });
    assert.equal(inlinePatchOpen(), false);
    assert.equal(rowsEl.querySelector('.inline-patch'), null);
    assert.equal(app.patches.size, 1, 'Esc never stages');
    const pending = openInlinePatch(app, 2, hooks);
    app.viewer.mode = 'hex';
    assert.equal(await pending, false, 'mode changes invalidate a pending editor');
    assert.equal(inlinePatchOpen(), false);
    app.viewer.mode = 'asm';
    // ARM64 only: other architectures fall back to the full editor
    app.store.set({ architecture: 'x86_64' });
    let fellBack = null;
    assert.equal(await openInlinePatch(app, 0, { fallback: (a) => { fellBack = a; } }), false);
    assert.equal(fellBack, 0x1000n);
  } finally { globalThis.requestAnimationFrame = prevRaf; env.restore(); }
});

test('stagePatchText detects hex, replaces the patch at the same address, and offers undo in the toast', async () => {
  const env = installDom();
  setLang('ja');
  try {
    const { stagePatchText } = await import('../js/tools-base.js');
    const { app } = makeApp();
    let undone = 0;
    app.undoEdit = () => { undone++; };
    assert.equal((await stagePatchText(app, 0x1008n, '1F2003D5')).ok, true);
    assert.equal(app.patches.list()[0].text, '1F 20 03 D5');
    assert.equal((await stagePatchText(app, 0x1008n, 'mov w0, #1; ret')).ok, true);
    assert.equal(app.patches.size, 1, 'same address is replaced');
    assert.equal(app.patches.list()[0].after.length, 8);
    const action = env.overlays.querySelector('.toast-action') || globalThis.document.body.querySelector('.toast-action');
    assert.ok(action, 'toast has an undo button');
    assert.equal(action.textContent, '元に戻す');
    action.click();
    assert.equal(undone, 1);
    assert.equal((await stagePatchText(app, 0x1008n, 'frob x0')).ok, false);
  } finally { env.restore(); }
});

test('showPatchEditor and stagePatchText support Hex editing and x86_64 quick patches while keeping asm gated', async () => {
  const env = installDom();
  setLang('en');
  try {
    const { showPatchEditor, stagePatchText } = await import('../js/tools-base.js');
    const { app } = makeApp();
    app.store.set({ architecture: 'x86_64' });

    const asmRes = await stagePatchText(app, 0x1001n, 'nop', { hex: false });
    assert.equal(asmRes.ok, false);

    const hexRes = await stagePatchText(app, 0x1001n, '31 C0 C3', { hex: true });
    assert.equal(hexRes.ok, true);
    assert.equal(app.patches.size, 1);

    await showPatchEditor(app, 0x1005n, null);
    const sheets = document.body.querySelectorAll('.patch-studio');
    const sheet = sheets[sheets.length - 1];
    assert.ok(sheet, 'patch studio sheet opened for x86_64');
    const asmBtn = sheet.querySelector('.patch-mode')?.children?.[0];
    assert.equal(asmBtn.disabled, true, 'asm mode button is disabled on x86_64');
    assert.match(sheet.textContent, /Always return 0|NOP/);
  } finally {
    setLang('ja');
    env.restore();
  }
});

test('manager: disable-all / enable-all and individual toggle record patch-toggle history and undo/redo cleanly', async () => {
  const env = installDom();
  setLang('en');
  try {
    const { showPatches } = await import('../js/tools-base.js');
    const { app, state } = makeApp();
    app._undoStack = [];
    app._redoStack = [];
    app._undoLimit = 50;
    app._applyingUndo = false;
    app._undoSeq = 0;
    app.viewer = { invalidate() {} };
    app.recordUndo = App.prototype.recordUndo.bind(app);
    app._applyUndoEntry = App.prototype._applyUndoEntry.bind(app);
    app.nextEditSeq = App.prototype.nextEditSeq.bind(app);
    app._notifyUndoStateChanged = App.prototype._notifyUndoStateChanged.bind(app);
    app._shouldUseTypeUndo = App.prototype._shouldUseTypeUndo.bind(app);
    app._shouldUseTypeRedo = App.prototype._shouldUseTypeRedo.bind(app);
    app.undoEdit = App.prototype.undoEdit.bind(app);
    app.redoEdit = App.prototype.redoEdit.bind(app);

    app.patches.add(0x1008n, [0, 0, 0x80, 0x52], [0x1f, 0x20, 0x03, 0xd5], { addr: 0x1008n, text: 'nop' });
    app.patches.add(0x100cn, [0xc0, 0x03, 0x5f, 0xd6], [0x1f, 0x20, 0x03, 0xd5], { addr: 0x100cn, text: 'nop' });
    showPatches(app, 0x1008n);

    // Disable all -> recorded in undoStack
    visibleSheet(env.overlays).querySelectorAll('button').find((b) => b.textContent === 'Disable all (test original)').click();
    assert.equal(app.patches.size, 0);
    assert.equal(app._undoStack.at(-1)?.type, 'patch-toggle');
    assert.equal(app._undoStack.at(-1)?.changes?.length, 2);

    // Undo disable-all -> both re-enabled
    assert.equal(app.undoEdit(), true);
    assert.equal(app.patches.size, 2);
    assert.equal(state.patches, 2);

    // Redo disable-all -> both disabled again
    assert.equal(app.redoEdit(), true);
    assert.equal(app.patches.size, 0);

    // New Enable all after Undo discards redoStack
    assert.equal(app.undoEdit(), true);
    assert.equal(app._redoStack.length, 1);
    showPatches(app, 0x1008n);
    // Individual toggle on first row -> records patch-toggle and clears redoStack
    const row = visibleSheet(env.overlays).querySelectorAll('.tappable').find((r) => /0x00001008/.test(r.textContent));
    assert.ok(row, 'patch row present');
    row.click();
    const disableMenuItem = env.overlays.querySelectorAll('button').find((b) => b.textContent === 'Disable (keep it)') || document.body.querySelectorAll('button').find((b) => b.textContent === 'Disable (keep it)');
    assert.ok(disableMenuItem, 'Disable menu item present');
    disableMenuItem.click();
    assert.equal(app.patches.size, 1);
    assert.equal(app._redoStack.length, 0, 'new toggle after undo discards redoStack');
  } finally { setLang('ja'); env.restore(); }
});

test('undoToast button routes through shared chronological app.undoEdit() path', async () => {
  const env = installDom();
  setLang('en');
  try {
    const { stagePatchText } = await import('../js/tools-base.js');
    const { app } = makeApp();
    app._undoStack = [];
    app._redoStack = [];
    app._undoLimit = 50;
    app._applyingUndo = false;
    app._undoSeq = 0;
    app.viewer = { invalidate() {} };
    app.recordUndo = App.prototype.recordUndo.bind(app);
    app._applyUndoEntry = App.prototype._applyUndoEntry.bind(app);
    app.nextEditSeq = App.prototype.nextEditSeq.bind(app);
    app._notifyUndoStateChanged = App.prototype._notifyUndoStateChanged.bind(app);
    app._shouldUseTypeUndo = App.prototype._shouldUseTypeUndo.bind(app);
    app._shouldUseTypeRedo = App.prototype._shouldUseTypeRedo.bind(app);
    app.undoEdit = App.prototype.undoEdit.bind(app);
    app.redoEdit = App.prototype.redoEdit.bind(app);

    const typeTx = new TypeTransactionManager({ initialState: { types: {} } });
    let typeUndone = 0;
    app.v6 = {
      typeTx,
      undoTypeEdit() { const r = typeTx.undo(); if (r.ok) typeUndone++; return r; },
      redoTypeEdit() { return typeTx.redo(); },
    };

    // 1. Patch A -> creates undoToast with Undo button
    const res = await stagePatchText(app, 0x1000n, 'nop');
    assert.equal(res.ok, true);
    assert.equal(app.patches.size, 1);
    const toastUndoBtn = env.overlays.querySelector('.toast-action') || document.body.querySelector('.toast-action');
    assert.ok(toastUndoBtn, 'undoToast rendered Undo button');

    // 2. Type edit B occurs after Patch A
    typeTx.begin({ label: 'type-edit' });
    typeTx.recordDelta('notesDelta', { key: '0x1000', after: 'void f()' });
    typeTx.commit();

    // 3. Clicking residual Patch A toast Undo button must undo latest edit (Type edit B) first, then Patch A on second click
    toastUndoBtn.click();
    assert.equal(typeUndone, 1, 'toast Undo undid Type edit B first');
    assert.equal(app.patches.size, 1, 'Patch A still present until next undo');

    toastUndoBtn.click();
    assert.equal(app.patches.size, 0, 'second click undid Patch A');
  } finally { setLang('ja'); env.restore(); }
});

for (const locale of ['en', 'ja']) {
  test(`REG-TOOLS-I18N: Plugins, sample preview and URL dialog follow ${locale}`, async () => {
    const env = installDom();
    const { closeAllSheets } = await import('../js/ui.js');
    closeAllSheets();
    const en = locale === 'en';
    setLang(locale);
    try {
      const { showPlugins } = await import('../js/tools-base.js');
      const { PluginHost } = await import('../js/plugins.js');
      const app = { plugins: new PluginHost({}) };
      await app.plugins.ready;
      showPlugins(app);
      const sheet = visibleSheet(env.overlays);
      assert.match(sheet.querySelector('.sheet-title').textContent, en ? /^Plugins$/ : /^プラグイン$/);
      assert.match(sheet.textContent, en ? /Installed plugins \(0\)/ : /登録済みプラグイン（0）/);
      assert.match(sheet.textContent, en ? /None yet/ : /まだありません/);
      if (en) assert.doesNotMatch(sheet.querySelector('.sheet-body').textContent, /[ぁ-んァ-ヶ一-龠]/);
      const button = (label) => sheet.querySelectorAll('button').find(b => b.textContent === label);
      button(en ? 'Load from URL' : 'URL から読み込む').click();
      const dialog = visibleSheet(env.overlays);
      assert.match(dialog.textContent, en ? /Enter the HTTPS URL/ : /URL（https:\/\/）を入力/);
      assert.match((await app.plugins.installFromUrl('http://example.org')).error,
        en ? /must use https/ : /https:\/\/ のみ/);
      dialog.querySelectorAll('.sheet-trail-link').at(-1).click();
      assert.equal(dialog.classList.contains('parked'), true);
      assert.equal(sheet.classList.contains('parked'), false);
      button(en ? 'View example' : 'サンプルを見る').click();
      const preview = visibleSheet(env.overlays);
      const source = preview.querySelector('.doc-code').textContent;
      assert.match(source, en ? /Largest functions/ : /大きい関数を並べる/);
      if (en) assert.doesNotMatch(preview.querySelector('.sheet-body').textContent, /[ぁ-んァ-ヶ一-龠]/);
      let installed;
      app.plugins.install = async text => { installed = text; return { added: [] }; };
      setLang(en ? 'ja' : 'en');
      preview.querySelector('.strong').click();
      assert.equal(installed, source, 'install exactly the reviewed source even after a language change');
      await tick();
    } finally { closeAllSheets(); setLang('ja'); env.restore(); }
  });

  test(`REG-TOOLS-I18N: Patches counts, controls and Mach-O note follow ${locale}`, async () => {
    const env = installDom();
    const { closeAllSheets } = await import('../js/ui.js');
    closeAllSheets();
    const en = locale === 'en';
    setLang(locale);
    try {
      const { showPatches } = await import('../js/tools-base.js');
      const { app, state } = makeApp();
      state.fileInfo = { formatId: 'macho' };
      showPatches(app, 0x1008n);
      const sheet = visibleSheet(env.overlays);
      assert.match(sheet.textContent, en ? /Patches \(0, 0 enabled\)/ : /書き換えの一覧（0 件・有効 0）/);
      assert.match(sheet.textContent, en ? /Patch here \(0x00001008\)/ : /この箇所を書き換える（0x00001008）/);
      assert.match(sheet.textContent, en ? /code-signed/ : /再署名/);
      if (en) assert.doesNotMatch(sheet.querySelector('.sheet-body').textContent, /[ぁ-んァ-ヶ一-龠]/);
      state.fileInfo = { formatId: 'elf' };
      showPatches(app);
      assert.doesNotMatch(visibleSheet(env.overlays).textContent, /code-signed|再署名/);
    } finally { closeAllSheets(); setLang('ja'); env.restore(); }
  });
}

test('REG-PLUGIN-SAMPLE-BOUNDED: archived stock example requests one bounded page from the real API', async () => {
  const { runInNewContext } = await import('node:vm');
  const { prefixExampleSource } = await import('../js/plugins.js');
  const { createApi } = await import('../js/script.js');
  const { SANDBOX_EXECUTION_CONTEXT } = await import('../js/sandbox.js');
  const { SymbolIndex } = await import('../js/symbols.js');
  const n = 100000;
  const addrs = BigUint64Array.from({ length:n }, (_, i) => 0x1000n + BigInt(i) * 8n);
  const ends = BigUint64Array.from(addrs, a => a + 4n);
  ends[255] = addrs[255] + 7n;
  ends[256] = addrs[256] + 8n; // larger, but outside the advertised 256-row prefix
  const region = { id:'code', vmAddr:0x1000n, size:8n * BigInt(n), exec:true };
  const names = Array.from({ length:n }, (_, i) => 'name_' + i + '_' + 'x'.repeat(170));
  const symbols = new SymbolIndex({ addrs, names, funcs:addrs, funcEnds:ends, regions:[region], discoveryComplete:true, allSeedsExact:true });
  const original = symbols.functionList.bind(symbols);
  const counts = [];
  symbols.functionList = (r, cap) => {
    const rows = original(r, cap);
    counts.push({ cap, size:rows.length });
    return rows;
  };
  const app = { symbols, store:{ get:(key) => key === 'regions' ? [region] : null } };
  const { api, print } = createApi(app, line => output.push(line));
  const context = Object.freeze({ [SANDBOX_EXECUTION_CONTEXT]:true, signal:new AbortController().signal });
  // Run only our own shipped, reviewed fixture, not any installed or user script.
  const output = [];
  let stock;
  setLang('en');
  try {
    runInNewContext(prefixExampleSource(), { hex:{ plugin:(def) => { stock = def; } } }, { timeout:2000 });
    await stock.run({ hex:api.hex, functions:(...args) => api.functions(...args, context) }, print);
    assert.deepEqual(counts, [{ cap:256, size:256 }]);
    assert.equal(output.length, 31);
    assert.match(output[0], /first 256 indexed functions/);
    assert.match(output[1], /7 B name_255_/);
    assert.ok(output.every(line => !line.includes('name_256_')));
    // A sparse size index used to look like the sample silently stopped early.
    symbols.funcEnds = new BigUint64Array(n);
    symbols.funcEnds[255] = addrs[255] + 7n;
    for (const [language, message] of [
      ['en', 'Sizes are known for 1 of 256 sampled functions; showing 1 of those.'],
      ['ja', '対象256件のうちサイズが分かるのは1件です。その中から1件を表示します。'],
    ]) {
      setLang(language);
      runInNewContext(prefixExampleSource(), { hex:{ plugin:(def) => { stock = def; } } }, { timeout:2000 });
      output.length = 0;
      await stock.run({ hex:api.hex, functions:(...args) => api.functions(...args, context) }, print);
      assert.equal(output.length, 3);
      assert.equal(output[1], message);
      assert.match(output[2], /7 B name_255_/);
    }
    setLang('en');
    runInNewContext(prefixExampleSource(), { hex:{ plugin:(def) => { stock = def; } } }, { timeout:2000 });
    output.length = 0;
    symbols.funcEnds = null;
    await stock.run({ hex:api.hex, functions:(...args) => api.functions(...args, context) }, print);
    assert.match(output[1], /sizes are unknown/);
    assert.equal(output.length, 12);
    assert.match(output[2], /name_0_/);
    output.length = 0;
    symbols.funcs = new BigUint64Array(0);
    await stock.run({ hex:api.hex, functions:(...args) => api.functions(...args, context) }, print);
    assert.match(output[1], /No functions are indexed yet/);
    assert.equal(output.length, 2);
  } finally { setLang('ja'); }
});

test('REG-PLUGIN-LEGACY-EXAMPLE: preview is offered only for the exact previously shipped sample', async () => {
  const env = installDom();
  const { closeAllSheets } = await import('../js/ui.js');
  const { showPlugins } = await import('../js/tools-base.js');
  const { examplePluginSource, isLegacyBundledExample } = await import('../js/plugins.js');
  // Exact source previews produced by the stock button before #10242.
  const oldSource = (name, description, unit) => `hex.plugin({
  name: ${JSON.stringify(name)},
  description: ${JSON.stringify(description)},
  async run(hex, print) {
    const list = (await hex.functions())
      .filter((f) => f.size)
      .sort((a, b) => Number(b.size - a.size))
      .slice(0, 30);
    for (const f of list) {
      print(hex.hex(f.addr), String(Number(f.size) / 4) + ${JSON.stringify(unit)}, f.name || '');
    }
  },
});`;
  const english = {
    index:0, id:'old-en:0', origin:'Example', name:'Largest functions',
    description:'List the 30 largest functions by instruction count.',
  };
  english.source = oldSource(english.name, english.description, ' instructions');
  const japanese = {
    index:0, id:'old-ja:0', origin:'サンプル', name:'大きい関数を並べる',
    description:'命令数の多い関数から順に 30 個。処理の中心を探すときに。',
  };
  japanese.source = oldSource(japanese.name, japanese.description, ' 命令');
  setLang('en');
  try {
    assert.equal(isLegacyBundledExample(english), true);
    assert.equal(isLegacyBundledExample(japanese), true);
    const edited = { ...english, id:'edited:0', source:english.source + '\n// customized' };
    const imported = { ...english, id:'imported:0', origin:'saved-example.js' };
    const current = { ...english, id:'current:0', source:examplePluginSource() };
    for (const entry of [edited, imported, current, { ...english, index:1 }]) {
      assert.equal(isLegacyBundledExample(entry), false);
    }
    const installs = [];
    const app = { plugins:{ plugins:[english, edited, imported, current], install:(...args) => {
      installs.push(args);
      return { added:[] };
    } } };
    showPlugins(app);
    const rows = env.overlays.querySelectorAll('.plugin-row');
    assert.equal(rows.length, 4);
    assert.match(rows[0].textContent, /Older bundled sample/);
    for (const row of rows.slice(1)) assert.doesNotMatch(row.textContent, /Older bundled sample/);
    rows[0].click();
    env.overlays.querySelector('.menu').querySelectorAll('button')
      .find(x => x.textContent === 'Preview current example').click();
    const preview = env.overlays.querySelectorAll('.sheet').at(-1);
    assert.match(preview.textContent, /hex\.functions\(\{ limit: 30, sort: 'size' \}\)/);
    assert.deepEqual(installs, []);
    preview.querySelectorAll('button').find(x => x.textContent === 'Install this example').click();
    await tick();
    assert.deepEqual(installs, [[current.source, 'Example']]);
    assert.equal(english.source, oldSource(english.name, english.description, ' instructions'));
    assert.match(edited.source, /customized$/);
  } finally { closeAllSheets(); setLang('ja'); env.restore(); }
});

test('REG-PLUGIN-ERROR-WRAP: only terminal plugin errors get a wrapping row', async () => {
  const env = installDom();
  const { closeAllSheets } = await import('../js/ui.js');
  const { showPlugins } = await import('../js/tools-base.js');
  const detail = 'The response reached the existing RPC limit. ' + 'LongWord'.repeat(90);
  setLang('en');
  try {
    const app = { plugins:{
      plugins:[{ id:'local', name:'Sample', description:'Example', origin:'local' }],
      run: async (_id, out) => { out('Address      Size'); return { error:detail }; },
    } };
    showPlugins(app);
    env.overlays.querySelector('.plugin-row').click();
    env.overlays.querySelector('.menu').querySelectorAll('button').find(x => x.textContent === 'Run').click();
    await tick();
    const output = env.overlays.querySelector('.plugin-result');
    assert.ok(output);
    const normal = output.querySelectorAll('.cl').find(x => x.textContent === 'Address      Size');
    assert.ok(normal && !normal.classList.contains('plugin-error-message'));
    assert.equal(output.querySelector('.plugin-error-message').textContent, '⚠ ' + detail);
  } finally { closeAllSheets(); setLang('ja'); env.restore(); }
});


test('REG-PLUGIN-OUTPUT-STATUS: count emitted entries, keep terminal rows distinct and expose scrolling', async () => {
  const env = installDom();
  const { closeAllSheets } = await import('../js/ui.js');
  const { showPlugins } = await import('../js/tools-base.js');
  const runs = [];
  const app = { plugins:{
    plugins:[{ id:'local', name:'Sample', description:'Example', origin:'local' }],
    run: (_id, out, { signal }) => new Promise((resolve, reject) => runs.push({ out, signal, resolve, reject })),
  } };
  const run = () => {
    env.overlays.querySelector('.plugin-row').click();
    env.overlays.querySelector('.menu').querySelectorAll('button').find(x => x.textContent === 'Run').click();
    const sheet = visibleSheet(env.overlays);
    const output = sheet.querySelector('.plugin-result');
    const status = sheet.querySelector('.hint');
    const rows = () => output.querySelectorAll('.cl').map(row => row.textContent);
    return { sheet, output, status, rows, ...runs.at(-1) };
  };
  setLang('en');
  try {
    showPlugins(app);
    const first = run();
    assert.equal(first.status.textContent, 'Running…');
    assert.equal(first.status.getAttribute('role'), 'status');
    assert.equal(first.output.getAttribute('tabindex'), '0');
    assert.equal(first.output.getAttribute('aria-label'), 'Plugin output');
    assert.equal(first.output.getAttribute('role'), 'region');
    const lines = Array.from({ length:31 }, (_, i) => 'ordinary dummy ' + i);
    for (const line of lines) first.out(line);
    first.resolve({ ok:true });
    await Promise.resolve();
    first.out('late during terminal');
    await tick();
    assert.deepEqual(first.rows(), [...lines, '— Done —']);
    assert.match(first.status.textContent, /Finished\. Output entries: 31\. Scroll the output area/);
    first.out('late line');
    assert.deepEqual(first.rows(), [...lines, '— Done —']);

    first.sheet.querySelector('.back').click();
    const superseded = run();
    superseded.out('old');
    superseded.sheet.querySelector('.back').click();
    const next = run();
    assert.equal(superseded.signal.aborted, true);
    superseded.out('stale');
    superseded.resolve({ error:'stale failure' });
    next.out('one');
    next.resolve({ error:'dummy failure' });
    await tick();
    assert.deepEqual(superseded.rows(), ['old']);
    assert.deepEqual(next.rows(), ['one', '⚠ dummy failure']);
    assert.match(next.status.textContent, /Output entries: 1\./);
    assert.doesNotMatch(next.status.textContent, /Finished/);

    next.sheet.querySelector('.back').click();
    setLang('ja');
    env.overlays.querySelector('.plugin-row').click();
    env.overlays.querySelector('.menu').querySelectorAll('button').find(x => x.textContent === '実行する').click();
    const emptySheet = visibleSheet(env.overlays);
    runs.at(-1).resolve({ ok:true });
    await tick();
    const emptyStatus = emptySheet.querySelector('.hint');
    assert.match(emptyStatus.textContent, /完了しました。 出力 0 件。/);
    assert.doesNotMatch(emptyStatus.textContent, /スクロール/);
  } finally { closeAllSheets(); setLang('ja'); env.restore(); }
});

test('REG-PLUGIN-PREVIOUS-SAMPLE: update notice targets only the exact previously bounded stock source', async () => {
  const env = installDom();
  const { closeAllSheets } = await import('../js/ui.js');
  const { showPlugins } = await import('../js/tools-base.js');
  const { examplePluginSource, isLegacyBundledExample, isPreviousBundledExample } = await import('../js/plugins.js');
  // Historical strings and template are independent of the new example's source.
  function oldBoundedSource(t) {
  return `hex.plugin({
  name: ${JSON.stringify(t('plugins.exampleName'))},
  description: ${JSON.stringify(t('plugins.exampleDescription'))},
  async run(hex, print) {
    // The sandbox counts the whole RPC response, not just the printed rows.
    const functions = await hex.functions(256);
    const list = functions
      .filter((f) => f.size)
      .sort((a, b) => Number(b.size - a.size))
      .slice(0, 30);
    print(${JSON.stringify(t('plugins.exampleSampleScope'))});
    if (!functions.length) {
      print(${JSON.stringify(t('plugins.exampleNoFunctions'))});
      return;
    }
    if (!list.length) {
      print(${JSON.stringify(t('plugins.exampleUnknownSizes'))});
      for (const f of functions.slice(0, 10)) print(hex.hex(f.addr), f.name || '');
      return;
    }
    for (const f of list) {
      print(hex.hex(f.addr), String(f.size) + ' B', f.name || '');
    }
  },
});`;
}
  const catalogues = [
    {
      "lang": "ja",
      "text": {
        "plugins.exampleOrigin": "サンプル",
        "plugins.exampleName": "大きい関数を並べる",
        "plugins.exampleDescription": "索引の先頭最大256件から、バイト数の大きい関数を最大30件表示します。",
        "plugins.exampleSampleScope": "索引の先頭最大256件を対象とするサンプルです。ファイル全体の順位ではありません。",
        "plugins.exampleNoFunctions": "索引に関数がまだありません。関数の索引を開き、読み込み後に再実行してください。",
        "plugins.exampleUnknownSizes": "この範囲でサイズが分かる関数はありません。先頭の関数を最大10件表示します（サイズ順ではありません）。"
      }
    },
    {
      "lang": "en",
      "text": {
        "plugins.exampleOrigin": "Example",
        "plugins.exampleName": "Largest functions",
        "plugins.exampleDescription": "List up to 30 functions by byte size among up to the first 256 indexed functions.",
        "plugins.exampleSampleScope": "Sample limited to the first 256 indexed functions. This is not a whole-file ranking.",
        "plugins.exampleNoFunctions": "No functions are indexed yet. Open the function index, wait for it to load, then run the sample again.",
        "plugins.exampleUnknownSizes": "Function sizes are unknown in this sample. Showing up to the first 10 functions, not sorted by size."
      }
    }
  ];
  const installs = [];
  try {
    for (const { lang, text } of catalogues) {
      setLang(lang);
      const bounded = {
        id:'bounded:0', index:0, name:text['plugins.exampleName'], description:text['plugins.exampleDescription'],
        origin:text['plugins.exampleOrigin'], source:oldBoundedSource(key => text[key]),
      };
      const current = { ...bounded, id:'current:0', source:examplePluginSource() };
      const candidates = [
        bounded, current,
        { ...bounded, id:'edited:0', source:bounded.source + '\n// customized' },
        { ...bounded, id:'other:0', origin:'imported.js' },
        { ...bounded, id:'second:1', index:1 },
      ];
      assert.equal(isLegacyBundledExample(bounded), false);
      assert.deepEqual(candidates.map(isPreviousBundledExample), [true,false,false,false,false]);
      const originalSources = candidates.map(row => row.source);
      showPlugins({ plugins:{ plugins:candidates, install:(...args) => { installs.push(args); return { added:[] }; } } });
      const rows = env.overlays.querySelectorAll('.plugin-row');
      const notice = lang === 'en' ? /does not report the count when only some sizes are known/ : /一部のサイズが不明な場合の件数表示がありません/;
      assert.match(rows[0].textContent, notice);
      for (const row of rows.slice(1)) assert.doesNotMatch(row.textContent, notice);
      rows[0].click();
      const label = lang === 'en' ? 'Preview current example' : '最新版のサンプルを見る';
      env.overlays.querySelector('.menu').querySelectorAll('button').find(x => x.textContent === label).click();
      assert.match(visibleSheet(env.overlays).textContent, /known\.length/);
      const beforeInstall = installs.length;
      assert.deepEqual(candidates.map(row => row.source), originalSources);
      const installLabel = lang === 'en' ? 'Install this example' : 'このサンプルを登録';
      visibleSheet(env.overlays).querySelectorAll('button').find(x => x.textContent === installLabel).click();
      await tick();
      assert.deepEqual(installs.slice(beforeInstall), [[current.source, bounded.origin]]);
      assert.deepEqual(candidates.map(row => row.source), originalSources);
      closeAllSheets();
    }
  } finally { closeAllSheets(); setLang('ja'); env.restore(); }
});
test('#10273: limit objects, zero and large indices stay bounded before RPC', async () => {
  const { runInNewContext } = await import('node:vm');
  const { createApi } = await import('../js/script.js');
  const { SANDBOX_EXECUTION_CONTEXT } = await import('../js/sandbox.js');
  const { SymbolIndex } = await import('../js/symbols.js');
  const { examplePluginSource, prefixExampleSource, isPrefixBundledExample } = await import('../js/plugins.js');
  const funcs = BigUint64Array.from({length:100000}, (_, i) => BigInt(i * 8));
  const ends = BigUint64Array.from(funcs, addr => addr + 4n);
  ends[1567] += 3n;
  const regions = [{id:'code', vmAddr:0n, size:800000n, exec:true}];
  const symbols = new SymbolIndex({funcs, addrs:funcs, names:Array.from(funcs, String), regions,
    funcEnds:ends, discoveryComplete:true, allSeedsExact:true});
  const controller = new AbortController();
  const context = { [SANDBOX_EXECUTION_CONTEXT]: true, signal:controller.signal };
  const lines = [];
  const { api, print } = createApi({symbols, store:{get:k => k === 'regions' ? regions : null}}, s => lines.push(s));
  const functions = (...args) => api.functions(...args, context);
  assert.equal(functions(0).length, 0);
  assert.deepEqual(functions({limit:5}), functions(5));
  assert.equal(functions({limit:5}).length, 5);
  assert.equal(functions().length, 4096);
  assert.equal(functions().capped, true);
  assert.throws(() => functions({limit:-1}), RangeError);
  const top = await functions({limit:3, sort:'size'});
  assert.equal(top.length, 3);
  assert.equal(top[0].addr, funcs[1567]);
  const original = prefixExampleSource();
  const entry = {source:original,index:0,origin:'サンプル'};
  assert.ok(isPrefixBundledExample(entry) || isPrefixBundledExample({...entry,origin:'Example'}));
  assert.equal(isPrefixBundledExample({...entry,source:original+' '}), false);
  let sample;
  runInNewContext(examplePluginSource(), {hex:{plugin:def => {sample=def;}}}, {timeout:2000});
  await sample.run({hex:api.hex, functions}, print);
  assert.match(lines[1], /7 B 12536/);
  assert.equal(lines.length, 31);
  symbols.funcEnds = null;
  lines.length = 0;
  await sample.run({hex:api.hex, functions}, print);
  assert.match(lines[1], /~8 B/);
  const pending = functions({limit:10,sort:'size'});
  controller.abort();
  await assert.rejects(pending, {name:'AbortError'});
});
