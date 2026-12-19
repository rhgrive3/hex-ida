// PR #9993 replay for ledger rows 493 (batch 7) and 494 (batch 8), js/ui/inline-patch.js.
// The DOM/app harness is copied from tests/patch-studio-ui.test.mjs. Each
// batch's base and source blobs and live js/ui/inline-patch.js run:
//  R1 (batch 7) default symbol resolver: typing `b _check` resolves _check
//     through app.symbols.names/addrs and validates (✓). Without the resolver
//     buildPatchInput gets {} and the line fails (✗).
//  R2 (batch 8) open sequence: a second openInlinePatch issued while the first
//     is still waiting for frames supersedes it. The first returns false and
//     exactly one editor exists.
// Static only (no harness path): moveTo truncates non-integer/NaN deltas and
// advances ceil(bytes/4) rows. Live has both: Math.trunc + isSafeInteger, and
// Math.ceil at both moveTo call sites.
// The batch 8 hunk that calls hooks.fallback when the mode changes during the
// frame wait is not taken: tests/patch-studio-ui.test.mjs ('mode changes
// invalidate a pending editor') requires a silent false there.
// Usage: node docs/audit/repro-pr-9993-row493-494-inline-patch.mjs
import assert from 'node:assert/strict';
import { PatchSet } from '../../js/patch.js';
import { setLang } from '../../js/i18n.js';
import { withHistoricalModule, liveModule, blobOf } from './pr-9993-J3-base-loader.mjs';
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

const PATH = 'js/ui/inline-patch.js';
const REVS = { b7base: '64aa023df', b7src: '53890d15dd9f', b8base: '7fd4d3082', b8src: 'bdb70d2b81c6' };

async function run(mod) {
  const env = installDom();
  const prevRaf = globalThis.requestAnimationFrame;
  globalThis.requestAnimationFrame = (cb) => setTimeout(cb, 0);
  setLang('en');
  try {
    const { app } = makeApp();
    const rows = [0x1000n, 0x1004n, 0x1008n, 0x100cn];
    const rowsEl = new Node('div'); const vp = new Node('div');
    globalThis.document.body.append(vp); vp.append(rowsEl);
    const pool = rows.map((_, i) => { const r = new Node('div'); r._row = i; r._top = i * 24; r._m = { offsetLeft: 120 }; rowsEl.append(r); return r; });
    const program = { 0: ['b.eq', '#0x1010'], 1: ['bl', '#0x2000'], 2: ['mov', 'w0, #0'], 3: ['ret', ''] };
    app.viewer = { mode: 'asm', rowH: 24, rowsEl, vp, pool,
      rowData: (row) => (rows[row] == null ? null : { address: rows[row], mnemonic: program[row][0], operands: program[row][1] }),
      select() {}, revealRow() {}, invalidate() {} };
    const hooks = { stage: async () => ({ ok: true, bytes: [0, 0, 0, 0] }), fallback: () => {} };
    const out = {};
    // R2: supersede a pending open.
    const first = mod.openInlinePatch(app, 2, hooks);
    const second = mod.openInlinePatch(app, 1, hooks);
    out.r2 = { first: await first, second: await second, editors: rowsEl.querySelectorAll('.inline-patch').length };
    // R1: default resolver.
    const input = rowsEl.querySelector('.inline-patch-input');
    if (input) {
      input.value = 'b _check';
      input.dispatchEvent({ type: 'input' });
      out.r1 = rowsEl.querySelector('.inline-patch-status')?.textContent ?? null;
    } else out.r1 = 'no-editor';
    mod.closeInlinePatch(false);
    return out;
  } catch (e) { return { throws: String(e) }; } finally { globalThis.requestAnimationFrame = prevRaf; env.restore(); }
}

const out = {};
for (const [k, rev] of Object.entries(REVS)) out[k] = await withHistoricalModule(rev, PATH, run);
out.live = await run(await liveModule(PATH));
console.log(JSON.stringify({ blobs: Object.fromEntries(Object.entries(REVS).map(([k, r]) => [k, blobOf(r, PATH)])), out }, null, 2));
assert.match(out.live.r1, /^✓/, 'R1 live resolves symbols by default');
assert.deepEqual(out.live.r2, { first: false, second: true, editors: 1 }, 'R2 live supersedes the pending open');
console.log('rows 493/494 replay: live retains R1 and R2');
