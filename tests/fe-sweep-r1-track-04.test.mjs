import test from 'node:test';
import assert from 'node:assert/strict';

/* ── Minimal DOM harness for Node-based UI regression tests ── */

class FakeClassList {
  constructor(el) { this._el = el; this._set = new Set(); }
  _sync(cls) {
    this._set = new Set(String(cls || '').split(/\s+/).filter(Boolean));
  }
  add(...names) { for (const n of names) if (n) this._set.add(n); }
  remove(...names) { for (const n of names) this._set.delete(n); }
  contains(n) { return this._set.has(n); }
  toString() { return [...this._set].join(' '); }
}

class FakeNode {
  constructor(nodeType, text = '') {
    this.nodeType = nodeType;
    this.parentNode = null;
    this.childNodes = [];
    this._text = String(text);
  }
  get isConnected() {
    let p = this;
    while (p) {
      if (p === globalThis.document?.body || p === globalThis.document?.documentElement) return true;
      p = p.parentNode;
    }
    return false;
  }
  get textContent() {
    if (this.nodeType === 3) return this._text;
    return this.childNodes.map((c) => c.textContent).join('');
  }
  set textContent(v) {
    this._text = v == null ? '' : String(v);
    if (this.nodeType !== 3) this.childNodes = this._text ? [new FakeNode(3, this._text)] : [];
  }
  remove() {
    if (!this.parentNode) return;
    const idx = this.parentNode.childNodes.indexOf(this);
    if (idx >= 0) this.parentNode.childNodes.splice(idx, 1);
    this.parentNode = null;
  }
}

class FakeElement extends FakeNode {
  constructor(tag) {
    super(1, '');
    this.tagName = String(tag).toUpperCase();
    this.classList = new FakeClassList(this);
    this.attributes = new Map();
    this.dataset = {};
    this.style = {};
    this.listeners = new Map();
    this.disabled = false;
    this.hidden = false;
    this.open = false;
    this.value = '';
    this.id = '';
    this.offsetParent = {};
    this._scrolled = 0;
  }
  get className() { return this.classList.toString(); }
  set className(v) { this.classList._sync(v); }
  // Reflect explicit tabindex without hiding the native default tab stops.
  get tabIndex() {
    const value = this.getAttribute('tabindex');
    if (value != null && /^[+-]?\d+$/.test(value.trim())) return Number(value);
    if (this.tagName === 'A') return this.attributes.has('href') ? 0 : -1;
    return /^(BUTTON|INPUT|SELECT|TEXTAREA|SUMMARY)$/.test(this.tagName) ? 0 : -1;
  }
  set tabIndex(v) { this.setAttribute('tabindex', v); }
  get children() { return this.childNodes.filter((c) => c.nodeType === 1); }
  get childElementCount() { return this.children.length; }
  get nextSibling() {
    if (!this.parentNode) return null;
    const idx = this.parentNode.childNodes.indexOf(this);
    return idx >= 0 ? (this.parentNode.childNodes[idx + 1] || null) : null;
  }
  setAttribute(k, v) { this.attributes.set(k, String(v)); if (k === 'id') this.id = String(v); }
  getAttribute(k) { return this.attributes.has(k) ? this.attributes.get(k) : null; }
  removeAttribute(k) { this.attributes.delete(k); }
  append(...nodes) {
    for (const n of nodes) {
      if (n == null) continue;
      if (typeof n === 'string') { this.appendChild(new FakeNode(3, n)); continue; }
      if (n.nodeType === 11) {
        for (const c of [...n.childNodes]) this.appendChild(c);
        continue;
      }
      this.appendChild(n);
    }
  }
  prepend(...nodes) {
    for (const n of [...nodes].reverse()) {
      if (!n) continue;
      n.remove();
      n.parentNode = this;
      this.childNodes.unshift(n);
    }
  }
  appendChild(n) {
    n.remove();
    n.parentNode = this;
    this.childNodes.push(n);
    return n;
  }
  insertBefore(n, ref) {
    n.remove();
    n.parentNode = this;
    const idx = ref ? this.childNodes.indexOf(ref) : -1;
    if (idx < 0) this.childNodes.push(n);
    else this.childNodes.splice(idx, 0, n);
    return n;
  }
  replaceChildren(...nodes) {
    for (const c of [...this.childNodes]) c.parentNode = null;
    this.childNodes = [];
    this.append(...nodes);
  }
  replaceWith(n) {
    if (!this.parentNode) return;
    const p = this.parentNode;
    const idx = p.childNodes.indexOf(this);
    n.remove();
    n.parentNode = p;
    p.childNodes[idx] = n;
    this.parentNode = null;
  }
  contains(node) {
    let cur = node;
    while (cur) {
      if (cur === this) return true;
      cur = cur.parentNode;
    }
    return false;
  }
  closest(sel) {
    let cur = this;
    while (cur && cur.nodeType === 1) {
      if (matchesSimple(cur, sel)) return cur;
      cur = cur.parentNode;
    }
    return null;
  }
  addEventListener(type, fn, opts) {
    const capture = typeof opts === 'boolean' ? opts : !!opts?.capture;
    const list = this.listeners.get(type) || [];
    list.push({ fn, capture });
    this.listeners.set(type, list);
  }
  removeEventListener(type, fn, opts) {
    const capture = typeof opts === 'boolean' ? opts : !!opts?.capture;
    const list = this.listeners.get(type);
    if (!list) return;
    const idx = list.findIndex((x) => x.fn === fn && x.capture === capture);
    if (idx >= 0) list.splice(idx, 1);
  }
  dispatchEvent(ev) {
    ev.target = ev.target || this;
    const list = [...(this.listeners.get(ev.type) || [])];
    for (const item of list) {
      if (ev._stopped) break;
      item.fn(ev);
    }
    return !ev.defaultPrevented;
  }
  click() {
    if (this.disabled) return;
    this.dispatchEvent(makeEvent('click', { target: this }));
  }
  focus() { globalThis.document.activeElement = this; }
  scrollIntoView() { this._scrolled++; }
  getBoundingClientRect() { return { left: 0, top: 0, width: 200, height: 120 }; }
  querySelectorAll(selector) {
    const parts = selector.split(',').map((s) => s.trim()).filter(Boolean);
    const out = [];
    const walk = (node) => {
      for (const c of node.children) {
        if (parts.some((p) => matchesSimple(c, p))) out.push(c);
        walk(c);
      }
    };
    walk(this);
    return out;
  }
  querySelector(selector) { return this.querySelectorAll(selector)[0] || null; }
}

function matchesSimple(el, sel) {
  if (sel.startsWith('.')) return el.classList.contains(sel.slice(1));
  if (sel.startsWith('#')) return el.id === sel.slice(1);
  if (sel === 'a[href]') return el.tagName === 'A' && el.attributes.has('href');
  if (sel === '[tabindex="0"]') return el.getAttribute('tabindex') === '0';
  const notDisabled = sel.endsWith(':not([disabled])');
  const tag = (notDisabled ? sel.slice(0, -':not([disabled])'.length) : sel).toUpperCase();
  if (el.tagName !== tag) return false;
  if (notDisabled && el.disabled) return false;
  return true;
}

function makeEvent(type, extra = {}) {
  const ev = {
    type,
    defaultPrevented: false,
    _stopped: false,
    cancelable: true,
    preventDefault() { this.defaultPrevented = true; },
    stopPropagation() { this._stopped = true; },
    ...extra,
  };
  return ev;
}

function installDom() {
  const docListeners = new Map();
  const body = new FakeElement('body');
  const documentElement = new FakeElement('html');
  documentElement.lang = 'ja';
  const overlays = new FakeElement('div');
  overlays.id = 'overlays';
  const appRoot = new FakeElement('div');
  appRoot.id = 'app';
  body.append(appRoot, overlays);
  documentElement.append(body);

  globalThis.Node = FakeNode;
  globalThis.document = {
    body,
    documentElement,
    activeElement: body,
    createElement: (tag) => new FakeElement(tag),
    createTextNode: (text) => new FakeNode(3, text),
    createDocumentFragment: () => new FakeNode(11, ''),
    getElementById: (id) => (id === 'overlays' ? overlays : id === 'app' ? appRoot : body.querySelector('#' + id)),
    addEventListener(type, fn, opts) {
      const capture = typeof opts === 'boolean' ? opts : !!opts?.capture;
      const list = docListeners.get(type) || [];
      list.push({ fn, capture });
      docListeners.set(type, list);
    },
    removeEventListener(type, fn, opts) {
      const capture = typeof opts === 'boolean' ? opts : !!opts?.capture;
      const list = docListeners.get(type);
      if (!list) return;
      const idx = list.findIndex((x) => x.fn === fn && x.capture === capture);
      if (idx >= 0) list.splice(idx, 1);
    },
    dispatchEvent(ev) {
      const list = [...(docListeners.get(ev.type) || [])];
      for (const item of list) {
        if (ev._stopped) break;
        item.fn(ev);
      }
      return !ev.defaultPrevented;
    },
  };
  globalThis.window = {
    innerWidth: 1024,
    innerHeight: 768,
    isSecureContext: false,
    addEventListener() {},
    removeEventListener() {},
    scrollTo() {},
    getSelection: () => null,
  };
  globalThis.requestAnimationFrame = (fn) => { fn(); return 1; };
  globalThis.cancelAnimationFrame = () => {};
  return { overlays, body };
}

const { overlays, body } = installDom();

const ui = await import('../js/ui.js');
const { rangeCopyItems, buildText } = await import('../js/rangecopy.js');
const panels = await import('../js/panels-base.js');

function resetOverlays() {
  ui.closeMenu();
  ui.closeAllSheets();
  overlays.replaceChildren();
  document.activeElement = body;
}

/* ── T4-01: showCandidates cryptoScan destructuring ── */
test('T4-01: showCandidates destructures cryptoScan from prepare without ReferenceError', async () => {
  resetOverlays();
  const region = { id: 1, name: '__text', vmAddr: 0x1000n, size: 0x100n, fileOffset: 0n, exec: true };
  const app = {
    store: { get: (k) => (k === 'currentRegion' ? region : k === 'fileInfo' ? { format: 'Mach-O', size: 256 } : null) },
    backend: { gen: 1, onScanProgress: null },
    sliceIndex: 0,
    symbols: { gen: 1, functionCount: 0, nameAt: () => null },
    fields: null,
    codeRegion: () => region,
    ensureStrings: async () => [],
    ensureProgram: async () => null,
    ensureShapes: async () => new Map(),
    ensureCryptoScan: async () => ({ constants: [] }),
  };

  panels.showCandidates(app, { id: 'hp', text: 'HP', terms: ['hp'] });
  await new Promise((r) => setTimeout(r, 40));

  const sheetText = overlays.textContent;
  assert.doesNotMatch(sheetText, /解析結果を表示できませんでした|The analysis result could not be shown/);
  resetOverlays();
});

/* ── T4-02: Sheet.trapFocus wraps from sheet root and includes summary/a[href] ── */
test('T4-02: Sheet.trapFocus traps Shift+Tab on sheet root and includes <summary>', () => {
  resetOverlays();
  const sheet = new ui.Sheet('Focus Test');
  const disc = ui.disclosure('Details');
  sheet.body.append(disc);
  const summary = disc.querySelector('summary');
  assert.ok(summary, 'disclosure summary exists');
  const excluded = ui.el('button', '', 'Programmatic focus only');
  excluded.tabIndex = -1;
  sheet.body.append(excluded);
  const done = sheet.root.querySelector('.sheet-done');
  assert.ok(done, 'Done button exists');

  // Focus starts on sheet.root when there are no inputs.
  assert.equal(document.activeElement, sheet.root);

  // Shift+Tab from the root wraps to the summary, not the explicit tabindex=-1 button.
  const ev1 = makeEvent('keydown', { key: 'Tab', shiftKey: true });
  sheet.root.dispatchEvent(ev1);
  assert.equal(ev1.defaultPrevented, true);
  assert.equal(document.activeElement, summary);

  // Tab from last focusable (<summary>) must wrap to first focusable (Done button).
  const ev2 = makeEvent('keydown', { key: 'Tab', shiftKey: false });
  sheet.root.dispatchEvent(ev2);
  assert.equal(ev2.defaultPrevented, true);
  assert.equal(document.activeElement, done);

  resetOverlays();
});

/* ── T4-03: showPinned "Show the number flow" falls back to flowHost when flow is replaced ── */
test('T4-03: showPinned flow button scrolls flowHost after flow is detached', () => {
  resetOverlays();
  const app = {
    store: { get: () => false },
    symbols: { nameAt: () => null },
    fields: null,
  };
  const pin = {
    goal: { id: 'hp', text: 'HP' },
    verdict: 'likely',
    missing: [],
    candidates: [],
    top: {
      kind: 'field',
      className: 'Player',
      plain: 'hp',
      offset: 0x10,
      type: 'i',
      size: 4,
      fusion: { probability: 0.9 },
      why: [],
      updates: [{ kind: 'read-modify-write', location: { base: 'x0', disp: 0x10n }, steps: [], store: { address: 0x1004n } }],
    },
  };
  panels.showPinned(app, pin);
  const flowHost = overlays.querySelector('.flow-host');
  assert.ok(flowHost);
  // Simulate attachIrFlow replacing children of flowHost (detaching original `flow`).
  flowHost.replaceChildren(ui.el('div', 'flow-view', 'IR flow'));

  const buttons = overlays.querySelectorAll('button');
  const flowBtn = buttons.find((b) => /数の流れを見る|Show the number flow/.test(b.textContent));
  assert.ok(flowBtn, 'flow button exists');
  flowBtn.click();
  assert.equal(flowHost._scrolled, 1);
  resetOverlays();
});

/* ── T4-04: instructionMenu handles missing rowData/address without TypeError ── */
test('T4-04: instructionMenu guards missing address and does not throw TypeError', () => {
  resetOverlays();
  const app = {
    store: { get: () => null },
    viewer: { rangeMode: false, rowData: () => null, rowAddress: () => null },
    symbols: { nameAt: () => null },
    startSelection() {},
  };
  assert.doesNotThrow(() => panels.instructionMenu(app, 0, 10, 10));
  // The copy actions live one level down, under 「コピー…」 (short row menu).
  const copyMenuBtn = overlays.querySelectorAll('button').find((b) => /^(コピー…|Copy…)$/.test(b.textContent));
  assert.ok(copyMenuBtn, 'copy submenu entry present');
  assert.doesNotThrow(() => copyMenuBtn.click());
  const menuButtons = overlays.querySelectorAll('button');
  const copyAddrBtn = menuButtons.find((b) => /アドレスをコピー|Copy address/i.test(b.textContent));
  assert.ok(copyAddrBtn, 'copy address button present');
  assert.equal(copyAddrBtn.disabled, true);
  resetOverlays();
});

/* ── T4-05: rangecopy hides asm items on non-disasm regions and guards wantAsm ── */
test('T4-05: rangeCopyItems omits asm options when region.disasm === false and buildText guards wantAsm', async () => {
  const dataRegion = { id: 2, name: '__cstring', vmAddr: 0x2000n, size: 16n, disasm: false };
  const app = {
    store: {
      get: (k) => {
        if (k === 'currentRegion') return dataRegion;
        if (k === 'canDisassemble') return true;
        if (k === 'hexJoined') return false;
        return null;
      },
    },
    viewer: {
      selectionRange: () => ({ start: 0, end: 0, count: 1 }),
      isVariableAsm: () => false,
      fixedInstructionSize: () => 4,
      rowAddress: (r) => 0x2000n + BigInt(r) * 4n,
    },
    symbols: { gen: 1, nameAt: () => null },
    backend: {
      fetchChunk: async () => ({
        bytes: new Uint8Array([0x41, 0x42, 0x43, 0x44]),
        mn: ['stale_mn'],
        ops: ['stale_ops'],
      }),
    },
  };

  const items = rangeCopyItems(app);
  assert.equal(items.length, 3, 'only rows/address/hex items should be offered on non-disasm region');

  const text = await buildText(app, dataRegion, { start: 0, end: 0, count: 1 }, 'asm', false);
  assert.equal(text, '', 'buildFixedText must not emit cached mn/ops when wantAsm is false');
});

/* ── T4-06: jumpToRegionRow switches region before goToRow ── */
test('T4-06: showBlockDetail switches back to target region before calling viewer.goToRow', () => {
  resetOverlays();
  const codeRegion = { id: 1, name: '__text', vmAddr: 0x1000n, size: 0x100n };
  const dataRegion = { id: 2, name: '__cstring', vmAddr: 0x4000n, size: 0x100n };
  const calls = [];
  let current = dataRegion;
  const app = {
    store: { get: (k) => (k === 'currentRegion' ? current : null) },
    selectRegion(r, opts) { calls.push(['selectRegion', r.id, opts?.silent]); current = r; },
    viewer: {
      goToRow(row) { calls.push(['goToRow', current.id, row]); },
      select(row) { calls.push(['select', row]); },
      mark(row) { calls.push(['mark', row]); },
    },
  };
  const model = { facts: {} };
  const block = { startRow: 5, endRow: 8, role: 'compute', level: 'high', confidence: 0.9, evidence: [], calls: [], instructions: [] };
  panels.showBlockDetail(app, model, block, codeRegion);

  const goBtn = overlays.querySelectorAll('button').find((b) => /この処理の先頭へ移動|Go to this step/.test(b.textContent));
  assert.ok(goBtn);
  goBtn.click();
  assert.deepEqual(calls[0], ['selectRegion', 1, true]);
  assert.deepEqual(calls[1], ['goToRow', 1, 5]);
  resetOverlays();
});

/* ── T4-07: alertDialog traps Tab and Escape only cancels topmost dialog ── */
test('T4-07: alertDialog traps Tab and Escape closes only the topmost dialog', () => {
  resetOverlays();
  let c1 = 0, c2 = 0;
  const d1 = ui.alertDialog('First', 'msg 1', { onConfirm: () => {}, onCancel: () => { c1++; } });
  const d2 = ui.alertDialog('Second', 'msg 2', { onConfirm: () => {}, onCancel: () => { c2++; } });

  const d2Buttons = d2.querySelectorAll('button');
  assert.equal(d2Buttons.length, 2);
  document.activeElement = d2Buttons[1];
  const tabEv = makeEvent('keydown', { key: 'Tab', shiftKey: false });
  document.dispatchEvent(tabEv);
  assert.equal(tabEv.defaultPrevented, true);
  assert.equal(document.activeElement, d2Buttons[0]);

  // IME cancellation belongs to the composition, not a pending decision.
  for (const init of [{ isComposing: true }, { keyCode: 229 }]) {
    const composing = makeEvent('keydown', { key: 'Escape', ...init });
    document.dispatchEvent(composing);
    assert.equal(composing.defaultPrevented, false);
    assert.equal(c2, 0, 'composition Escape must not cancel the foreground decision');
    assert.equal(d2.isConnected, true);
    assert.equal(d1.isConnected, true);
  }
  const esc1 = makeEvent('keydown', { key: 'Escape' });
  document.dispatchEvent(esc1);
  assert.equal(c2, 1);
  assert.equal(c1, 0, 'first dialog must remain open after one Escape');
  assert.equal(d1.isConnected, true);

  const esc2 = makeEvent('keydown', { key: 'Escape' });
  document.dispatchEvent(esc2);
  assert.equal(c1, 1);
  resetOverlays();
});

/* ── T4-08: showDetail onClose does not clear another detail sheet's detailRefresh ── */
test('T4-08: closing an older showDetail sheet does not clobber active detailRefresh', async () => {
  resetOverlays();
  const app = {
    store: { get: () => null },
    viewer: { rowData: () => ({ address: 0x1000n, mnemonic: null }) },
    symbols: { functionCount: 0, gen: 1, nameAt: () => null },
    detailRefresh: null,
  };
  panels.showDetail(app, 0);
  const firstHandler = app.detailRefresh;
  assert.equal(typeof firstHandler, 'function');

  panels.showDetail(app, 1);
  const secondHandler = app.detailRefresh;
  assert.equal(typeof secondHandler, 'function');
  assert.notEqual(secondHandler, firstHandler);

  // Navigate back to first sheet, then open a third sheet to destroyForward(second).
  ui.closeTopSheet();
  const third = new ui.Sheet('Third');
  // Second's onClose ran; now manually verify when first was active, if second replaced it,
  // or vice versa: destroy first after a new detail sheet owns detailRefresh.
  third.close();
  await new Promise((r) => setTimeout(r, 10));

  // Direct ownership check: open A, open B, close A via chain trimming / direct replacement.
  panels.showDetail(app, 2);
  const owner = app.detailRefresh;
  const dummy = () => {};
  app.detailRefresh = dummy;
  ui.closeAllSheets();
  assert.equal(app.detailRefresh, dummy, 'onClose must not clear a foreign detailRefresh handler');
  resetOverlays();
});

/* ── T4-09: showDataTable rejects non-integer / huge column inputs without RangeError ── */
test('T4-09: showDataTable rejects decimals and overflow offsets without throwing', () => {
  resetOverlays();
  const schema = {
    files: ['items.csv'],
    loader: 0x1000n,
    best: {
      kind: 'indexed',
      columns: null,
      columnStride: 4,
      storeAddr: 0x1010n,
      offsetOf(i) { return Number.isInteger(i) && i >= 0 ? i * 4 : null; },
    },
  };
  const app = { lastGoal: null };
  panels.showDataTable(app, schema);

  const input = overlays.querySelector('input');
  const btn = overlays.querySelectorAll('button').find((b) => /どこにあるか|Where is it/.test(b.textContent));
  const answer = overlays.querySelector('.hint');
  assert.ok(input && btn && answer);

  input.value = '1.5';
  assert.doesNotThrow(() => btn.click());
  assert.match(answer.textContent, /整数|whole number/);

  input.value = '1e308';
  assert.doesNotThrow(() => btn.click());
  assert.match(answer.textContent, /整数|whole number/);

  input.value = '3';
  assert.doesNotThrow(() => btn.click());
  assert.match(answer.textContent, /0x00000008/);
  resetOverlays();
});

/* ── T4-10: wordValue rejects non-hex bytes instead of returning 0x00000000 ── */
test('T4-10: showDetail does not render 0x00000000 binary breakdown for non-hex bytes', () => {
  resetOverlays();
  const region = { id: 1, name: '__text', vmAddr: 0x1000n, size: 0x100n, fileOffset: 0x200n };
  const app = {
    store: {
      get: (k) => {
        if (k === 'currentRegion') return region;
        if (k === 'canDisassemble') return true;
        if (k === 'displayMode') return 'asm';
        if (k === 'architecture') return 'arm64';
        return null;
      },
    },
    viewer: {
      rowData: () => ({ address: 0x1000n, mnemonic: 'nop', operands: '', bytes: '?? ?? ?? ??' }),
    },
    symbols: { functionCount: 0, gen: 1, nameAt: () => null },
  };
  panels.showDetail(app, 0);
  assert.doesNotMatch(overlays.textContent, /0x00000000|00000000 00000000/, 'non-hex bytes must not decode to 0x00000000');
  resetOverlays();
});
