import assert from 'node:assert/strict';
import test from 'node:test';
import { buildOmniboxCandidates, dispatchOmniboxItem } from '../../js/ui/omnibox-dispatch.js';
import { SYM_DEFINED, SYM_STUB } from '../../js/symbols.js';

class MockClassList {
  constructor() { this.set = new Set(); }
  add(...tokens) { for (const t of tokens) if (t) this.set.add(t); }
  remove(...tokens) { for (const t of tokens) this.set.delete(t); }
  contains(t) { return this.set.has(t); }
  toggle(t, force) {
    if (force === undefined) {
      if (this.set.has(t)) { this.set.delete(t); return false; }
      this.set.add(t); return true;
    }
    if (force) this.set.add(t); else this.set.delete(t);
    return Boolean(force);
  }
}

class MockElement {
  constructor(tag = 'div') {
    this.tagName = tag.toUpperCase();
    this.children = [];
    this.parentNode = null;
    this.listeners = new Map();
    this.classList = new MockClassList();
    this.attributes = new Map();
    this.style = {
      map: new Map(),
      setProperty(k, v) { this.map.set(k, String(v)); },
      getPropertyValue(k) { return this.map.get(k) || ''; },
    };
    this.dataset = {};
    this.id = '';
    this.hidden = false;
    this.disabled = false;
    this.value = '';
    this.type = '';
    this._textContent = '';
    this.isConnected = true;
  }
  get childNodes() { return this.children; }
  set className(v) { this.classList.set = new Set(String(v || '').split(/\s+/).filter(Boolean)); }
  get className() { return [...this.classList.set].join(' '); }
  set textContent(v) { this._textContent = String(v ?? ''); this.children = []; }
  get textContent() { return this.children.length ? this.children.map((c) => c.textContent).join('') : this._textContent; }
  append(...nodes) {
    for (const n of nodes) {
      if (n == null) continue;
      if (typeof n === 'string') {
        const span = new MockElement('span');
        span.textContent = n;
        span.parentNode = this;
        this.children.push(span);
      } else {
        n.parentNode = this;
        this.children.push(n);
      }
    }
  }
  prepend(...nodes) {
    for (let i = nodes.length - 1; i >= 0; i--) {
      const n = nodes[i];
      if (!n || typeof n === 'string') continue;
      n.parentNode = this;
      this.children.unshift(n);
    }
  }
  replaceChildren(...nodes) { this.children = []; this._textContent = ''; this.append(...nodes); }
  remove() {
    if (!this.parentNode) return;
    const idx = this.parentNode.children.indexOf(this);
    if (idx >= 0) this.parentNode.children.splice(idx, 1);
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
  addEventListener(type, fn) {
    if (!this.listeners.has(type)) this.listeners.set(type, []);
    this.listeners.get(type).push(fn);
  }
  removeEventListener(type, fn) {
    const arr = this.listeners.get(type);
    if (!arr) return;
    const idx = arr.indexOf(fn);
    if (idx >= 0) arr.splice(idx, 1);
  }
  dispatchEvent(ev) {
    const event = typeof ev === 'string' ? { type: ev, target: this, preventDefault() {} } : ev;
    if (!event.target) event.target = this;
    // Let the test await the real async submit listener, not a guessed delay.
    return Promise.all([...(this.listeners.get(event.type) || [])].map(fn => fn(event)));
  }
  setAttribute(k, v) { this.attributes.set(k, String(v)); }
  getAttribute(k) { return this.attributes.get(k) ?? null; }
  removeAttribute(k) { this.attributes.delete(k); }
  getBoundingClientRect() { return { top: 0, left: 0, right: 300, bottom: 40, width: 300, height: 40 }; }
  focus() { if (globalThis.document) globalThis.document.activeElement = this; this.dispatchEvent('focus'); }
  blur() { if (globalThis.document?.activeElement === this) globalThis.document.activeElement = null; }
  select() {}
  click() { this.dispatchEvent({ type: 'click', target: this, preventDefault() {} }); }
  querySelector(sel) { return this.querySelectorAll(sel)[0] ?? null; }
  querySelectorAll(sel) {
    const out = [];
    const cls = sel.startsWith('.') ? sel.slice(1) : null;
    const walk = (node) => {
      for (const child of node.children) {
        if ((cls && child.classList.contains(cls)) || (!cls && child.tagName === sel.toUpperCase())) out.push(child);
        walk(child);
      }
    };
    walk(this);
    return out;
  }
}

function setupMockDom() {
  const prevDoc = globalThis.document;
  const prevWin = globalThis.window;
  const prevRaf = globalThis.requestAnimationFrame;
  const prevMatchMedia = globalThis.matchMedia;
  const prevUiRoot = globalThis.__HEX_UI_ROOT__;
  const body = new MockElement('body');
  const overlays = new MockElement('div');
  overlays.id = 'overlays';
  body.append(overlays);
  const documentElement = new MockElement('html');
  const mockDoc = {
    body,
    documentElement,
    activeElement: null,
    createElement: (tag) => new MockElement(tag),
    createDocumentFragment: () => new MockElement('#fragment'),
    getElementById: (id) => {
      const find = (node) => {
        if (node.id === id) return node;
        for (const c of node.children) { const r = find(c); if (r) return r; }
        return null;
      };
      return find(body);
    },
    querySelector: (sel) => body.querySelector(sel),
    querySelectorAll: (sel) => body.querySelectorAll(sel),
    addEventListener() {},
    removeEventListener() {},
  };
  const mockWin = {
    innerWidth: 1024,
    visualViewport: { addEventListener() {}, removeEventListener() {} },
    matchMedia: () => ({ matches: false, addEventListener() {}, removeEventListener() {} }),
    addEventListener() {},
    removeEventListener() {},
  };
  globalThis.document = mockDoc;
  globalThis.window = mockWin;
  globalThis.requestAnimationFrame = (fn) => setTimeout(fn, 0);
  globalThis.matchMedia = mockWin.matchMedia;
  globalThis.__HEX_UI_ROOT__ = documentElement;
  return {
    body,
    mockDoc,
    restore() {
      globalThis.document = prevDoc;
      globalThis.window = prevWin;
      globalThis.requestAnimationFrame = prevRaf;
      globalThis.matchMedia = prevMatchMedia;
      globalThis.__HEX_UI_ROOT__ = prevUiRoot;
    },
  };
}

// #9993: the 80ms debounce can queue another turn for external-sym.
// Wait for the scheduled render, keeping a deadline for a missing dropdown.
async function waitForDropdown(results) {
  const deadline = performance.now() + 2000;
  while (results.hidden && performance.now() < deadline) {
    await new Promise(resolve => setTimeout(resolve, 5));
  }
}

// Synthetic binary fixture for omnibox decision table
const INTERNAL_ADDR = 0x2000n;
const EXTERNAL_ADDR = 0x9000n;
const CODE_ADDR = 0x1000n;

function createSyntheticApp(events) {
  const regions = [
    { name: '__text', section: '__text', vmAddr: 0x1000n, size: 0x4000n, exec: true, read: true },
    { name: '__stubs', section: '__stubs', vmAddr: 0x9000n, size: 0x1000n, exec: true, read: true },
  ];
  const strings = [
    { addr: 0x5000n, text: 'ステージ選択画面' },
    { addr: 0x5040n, text: 'debug_banner' },
  ];
  const funcs = new BigUint64Array([CODE_ADDR, INTERNAL_ADDR, EXTERNAL_ADDR]);
  const symAddrs = new BigUint64Array([CODE_ADDR, INTERNAL_ADDR, EXTERNAL_ADDR]);
  const symKinds = new Uint8Array([SYM_DEFINED, SYM_DEFINED, SYM_STUB]);
  const symFlags = new Uint8Array([0, 0, 0]);
  const symNames = ['entry_main', 'calc_damage', '_malloc'];

  return {
    symbols: {
      addrs: symAddrs,
      kinds: symKinds,
      flags: symFlags,
      names: symNames,
      funcs,
      imports: [{ name: '_malloc', readable: 'malloc', addr: EXTERNAL_ADDR }],
      exact(addr) {
        const idx = symAddrs.indexOf(BigInt(addr));
        return idx >= 0 ? { name: symNames[idx], addr: symAddrs[idx], kind: symKinds[idx] } : null;
      },
      nameAt(addr) {
        const idx = symAddrs.indexOf(BigInt(addr));
        return idx >= 0 ? symNames[idx] : null;
      },
      functionAt(addr) {
        const big = BigInt(addr);
        return funcs.includes(big) ? { start: big } : null;
      },
      functionStartAt(addr) {
        const big = BigInt(addr);
        return funcs.includes(big) ? big : null;
      },
    },
    store: {
      get(key) {
        if (key === 'fileInfo') return { name: 'synthetic.bin', size: 0x10000 };
        if (key === 'regions') return regions;
        if (key === 'strings') return strings;
        return null;
      },
    },
    navigation: { entries: () => [] },
    bookmarks: { list: () => [] },
    goToAddress(addr) {
      events.push({ type: 'goToAddress', addr: BigInt(addr).toString() });
      return true;
    },
    showCandidates(goal) {
      events.push({ type: 'showCandidates', goalId: goal?.id || 'free', text: goal?.text || '' });
    },
  };
}

test('omnibox decision table: priority order, external symbol restraint, and Japanese free-text routing', async () => {
  const events = [];
  const app = createSyntheticApp(events);

  const deps = {
    parseAddressInput: (_a, raw) => (/^0x[0-9a-f]+$/i.test(raw) ? BigInt(raw) : null),
    resolveUniqueExactSymbol: (_a, name, { excludeExternal = false } = {}) => {
      const n = name.toLowerCase();
      if (n === 'calc_damage') return { addr: INTERNAL_ADDR, ambiguous: false };
      if ((n === '_malloc' || n === 'malloc' || n === 'imp__malloc') && !excludeExternal) {
        return { addr: EXTERNAL_ADDR, ambiguous: false };
      }
      return { addr: null, ambiguous: false };
    },
    isFunctionStart: (_a, addr) => BigInt(addr) === INTERNAL_ADDR || BigInt(addr) === CODE_ADDR,
    isExternalSymbolAddr: (_a, addr) => BigInt(addr) === EXTERNAL_ADDR,
    symbolAddress: (_a, name) => (name.toLowerCase() === 'imp__malloc' ? EXTERNAL_ADDR : null),
    bookmarkListOf: () => [],
    bookmarkLabel: (_a, addr) => `0x${BigInt(addr).toString(16)}`,
    functionName: (_a, addr) => (BigInt(addr) === INTERNAL_ADDR ? 'calc_damage' : '_malloc'),
    matchingFunctionItems: async (_a, q) => {
      const ql = q.toLowerCase();
      const all = [
        { name: 'calc_damage', addr: INTERNAL_ADDR },
        { name: '_malloc', addr: EXTERNAL_ADDR },
      ];
      return all.filter((x) => x.name.toLowerCase().includes(ql));
    },
    externalItems: (_a, q) => ('_malloc'.includes(q.toLowerCase()) ? [{ name: 'malloc', addr: EXTERNAL_ADDR, meta: 'Imported API' }] : []),
    queryStrings: async (_a, q) => (q.includes('ステージ') ? [{ addr: 0x5000n, text: 'ステージ選択画面' }] : []),
    recentNavEntries: () => [],
    hasVirtualTree: () => false,
    ja: () => true,
  };

  // Decision table: [inputKind, query, expectedTopKind, expectedRouteOrAction]
  const DECISION_TABLE = [
    ['address', '0x1000', 'address', 'code:4096'],
    ['internal-function', 'calc_damage', 'function', 'pseudocode:8192'],
    ['external-no-prefix', '_malloc', 'search-all', 'explorer:external:_malloc'],
    ['external-with-prefix', 'imp__malloc', 'function', `pseudocode:${EXTERNAL_ADDR.toString()}`],
    ['goal-ja', 'コインを増やす', 'investigate', 'goal:money'],
    ['goal-en', 'Increase coins', 'investigate', 'goal:money'],
    ['ja-compilable-free', 'プレイヤーのHPを減らす', 'investigate', 'goal:hp'],
    ['ja-string-free', 'ステージ選択', 'search-strings', 'explorer:strings:ステージ選択'],
    ['ja-zero-hit-free', '全く存在しない謎の処理', 'no-results-next', 'next-actions:全く存在しない謎の処理'],
  ];

  for (const [label, query, expectedKind, expectedOutcome] of DECISION_TABLE) {
    const res = await buildOmniboxCandidates(app, query, deps);
    assert.ok(res.items.length > 0, `${label}: must produce at least one item`);
    const top = res.items[0];
    assert.equal(top.kind, expectedKind, `${label}: top kind mismatch`);

    if (label === 'external-no-prefix') {
      assert.ok(res.items.some((x) => x.kind === 'external'), `${label}: external symbol must still appear as a candidate`);
    }

    const recorded = [];
    const ctx = {
      app,
      router: {
        navigate(url) { recorded.push(`nav:${url}`); return true; },
      },
      ja: () => true,
      runCommand: () => true,
      toast: (msg) => recorded.push(`toast:${msg}`),
      getAssistant: () => null,
      rememberQuery: () => {},
      showGoalCandidates: (_a, goal) => recorded.push(`goal:${goal.id}`),
      runInvestigation: (_a, q) => recorded.push(`investigate:${q}`),
      openAddressTarget: (_a, _r, addr, opts) => recorded.push(`${opts?.preferTab || 'code'}:${BigInt(addr).toString()}`),
      showNoResultsNextActions: (q) => recorded.push(`next-actions:${q}`),
      toCode: top.kind === 'address',
    };
    dispatchOmniboxItem(top, ctx);

    if (expectedOutcome.startsWith('code:')) {
      assert.ok(recorded.includes(`nav:/code/${expectedOutcome.slice(5)}`), `${label}: ${JSON.stringify(recorded)}`);
    } else if (expectedOutcome.startsWith('pseudocode:')) {
      assert.ok(recorded.includes(expectedOutcome), `${label}: ${JSON.stringify(recorded)}`);
    } else if (expectedOutcome.startsWith('explorer:')) {
      const [, scope, q] = expectedOutcome.split(':');
      assert.ok(recorded.includes(`nav:/explorer/${scope}?q=${encodeURIComponent(q)}`), `${label}: ${JSON.stringify(recorded)}`);
    } else {
      assert.ok(recorded.includes(expectedOutcome), `${label}: ${JSON.stringify(recorded)}`);
    }
  }
});

test('installCommandCenter: Dropdown Top Item, Enter, and Go button agree across all 6 query classes', async () => {
  const dom = setupMockDom();
  try {
    const { installCommandCenter } = await import('../../js/ui/product-base.js');
    const host = new MockElement('div');
    const actions = { register() {} };
    const actionsLog = [];
    const router = {
      navigate(url) { actionsLog.push(`nav:${url}`); return true; },
    };
    const app = createSyntheticApp([]);
    app.goToAddress = (addr) => { actionsLog.push(`goto:${BigInt(addr).toString()}`); return true; };
    app.showCandidates = (goal) => { actionsLog.push(`goal:${goal?.id || 'free'}`); };

    const cc = installCommandCenter(app, router, actions, host, () => null);
    const form = host.querySelector('.ui-command-center');
    const results = host.querySelector('.ui-command-results');
    const goBtn = host.querySelector('.ui-command-go');
    assert.ok(form && results && goBtn);

    const sixCases = [
      { name: 'address', query: '0x1000' },
      { name: 'internal-fn', query: 'calc_damage' },
      { name: 'external-sym', query: '_malloc' },
      { name: 'goal-ja', query: 'コインを増やす' },
      { name: 'goal-en', query: 'Increase coins' },
      { name: 'ja-free-text', query: '全く存在しない謎の処理' },
    ];

    for (const tc of sixCases) {
      // 1. Dropdown top item click
      actionsLog.length = 0;
      cc.input.focus();
      cc.input.value = tc.query;
      cc.input.dispatchEvent('input');
      await waitForDropdown(results);
      assert.equal(results.hidden, false, `${tc.name}: dropdown should open`);
      assert.ok(results.children.length > 0, `${tc.name}: dropdown should have items`);
      results.children[0].click();
      const dropdownSheets = dom.body.querySelectorAll('.sheet').length;
      const dropdownOutcome = [...actionsLog, `sheets:${dropdownSheets}`];

      // 2. Enter (before dropdown opens — form submit)
      actionsLog.length = 0;
      cc.input.focus();
      cc.input.value = tc.query;
      await form.dispatchEvent({ type: 'submit', target: form, preventDefault() {} });
      const enterSheets = dom.body.querySelectorAll('.sheet').length;
      const enterOutcome = [...actionsLog, `sheets:${enterSheets - dropdownSheets}`];

      // 3. Go button click (submit)
      actionsLog.length = 0;
      cc.input.focus();
      cc.input.value = tc.query;
      await form.dispatchEvent({ type: 'submit', target: goBtn, preventDefault() {} });
      const goSheets = dom.body.querySelectorAll('.sheet').length;
      const goOutcome = [...actionsLog, `sheets:${goSheets - enterSheets}`];

      assert.ok(dropdownOutcome.length > 0, `${tc.name}: dropdown click must perform an action`);
      assert.deepEqual(enterOutcome, dropdownOutcome, `${tc.name}: Enter must match dropdown top item`);
      assert.deepEqual(goOutcome, dropdownOutcome, `${tc.name}: Go button must match dropdown top item`);
    }

    cc.destroy();
  } finally {
    dom.restore();
  }
});

test('REG-DEMANGLED-JUMP: Enter only jumps to unambiguous display names', async () => {
  const dom = setupMockDom();
  try {
    const { installCommandCenter } = await import('../../js/ui/product-base.js');
    const app = createSyntheticApp([]);
    const host = new MockElement('div');
    app.symbols.names[1] = '_ZN6Widget4tickEv';
    const routes = [];
    const cc = installCommandCenter(app, {navigate:url => routes.push(url)}, {register() {}}, host, () => null);
    const submit = async value => {
      routes.length = 0;
      cc.input.value = value;
      await host.querySelector('.ui-command-center').dispatchEvent('submit');
      return routes.filter(route => route.startsWith('/function/'));
    };
    try {
      assert.deepEqual(await submit('Widget::tick'), ['/function/8192/pseudocode']);
      assert.deepEqual(await submit('Widget::tick()'), ['/function/8192/pseudocode']);
      assert.deepEqual(await submit('Widget :: tick( )'), ['/function/8192/pseudocode']);
      // REG-QUALIFIED-JUMP: shortName drops the namespace, readableName
      // keeps the argument list. A pasted qualified method may omit it.
      app.symbols.names[1] = '_ZN6Widget4tickEii';
      app.symbols.gen = 1;
      assert.deepEqual(await submit('Widget::tick(int,int)'), ['/function/8192/pseudocode']);
      assert.deepEqual(await submit('Widget::tick(int, int)'), ['/function/8192/pseudocode']);
      // REG-STRIPPED-CLASS: bainary-test has RTTI for Director but no
      // getInstance symbol. Never treat its vtable as the method.
      const rtti = { classes: [{ name: 'cocos2d::Director', vtableVa: 0x1013b2c30n }] };
      app.v6Workbench = { getCxxRtti: () => rtti };
      assert.deepEqual(await submit('cocos2d::Director::getInstance'), []);
      assert.deepEqual(routes, ['/explorer/classes?q=cocos2d%3A%3ADirector']);
      // PR #10317: don't search the namespace alone for a class-only query.
      await submit('cocos2d::Director');
      assert.deepEqual(routes, ['/explorer/classes?q=cocos2d%3A%3ADirector']);
      app.v6Workbench = { getCxxRtti: () => ({ classes: [{ name: 'cocos2d::CCDirector' }, {name:'Sprite'}, { name:'ns::ui::Panel' }] }) };
      await submit('ns::ui::Panel');
      assert.deepEqual(routes, ['/explorer/classes?q=ns%3A%3Aui%3A%3APanel']);
      await submit('Sprite::draw');
      assert.deepEqual(routes, ['/explorer/classes?q=Sprite']);
      await submit('cocos2d::Director');
      assert.deepEqual(routes, ['/explorer/classes?q=Director']);
      await submit('cocos2d::Director::getInstance');
      assert.deepEqual(routes, ['/explorer/classes?q=Director']);
      await submit('other::Director::getInstance');
      assert.ok(!routes.some(route => route.startsWith('/explorer/classes')));
      app.symbols.names[1] = '__ZN7cocos2d8Director11getInstanceEv';
      app.symbols.gen++;
      assert.deepEqual(await submit('cocos2d::Director::getInstance'), ['/function/8192/pseudocode']);
      app.symbols.names[0] = '__ZN7cocos2d8Director11getInstanceEi';
      app.symbols.gen++;
      assert.deepEqual(await submit('cocos2d::Director::getInstance'), []);
      assert.deepEqual(await submit('cocos2d::Director::getInstance(int)'), ['/function/4096/pseudocode']);
      app.symbols.names[1] = '_ZN6Widget4tickEv';
      app.symbols.names[0] = '_ZN6Widget4tickEi';
      app.symbols.gen++;
      assert.deepEqual(await submit('Widget::tick'), []);
      assert.deepEqual(await submit('Widget::tick(int)'), ['/function/4096/pseudocode']);
      // PR #10307: template arguments disappear from the short name.
      app.symbols.names[0] = '_ZN6WidgetIiE4tickEv';
      app.symbols.gen++;
      assert.deepEqual(await submit('Widget::tick'), []);
      assert.deepEqual(await submit('Widget<int>::tick()'), ['/function/4096/pseudocode']);
      app.symbols.renames = new Map([[INTERNAL_ADDR, 'renamed']]);
      assert.deepEqual(await submit('Widget::tick()'), []);
    } finally { cc.destroy(); }
  } finally { dom.restore(); }
});

test('REG-OMNIBOX-SWITCH: file changes retire the active option and a pending submit', async (t) => {
  const dom = setupMockDom();
  try {
    const { installCommandCenter } = await import('../../js/ui/product-base.js');
    const { Store } = await import('../../js/state.js');
    t.mock.timers.enable({ apis: ['setTimeout'] });
    const app = createSyntheticApp([]);
    const host = new MockElement();
    const routes = [];
    app.store = new Store();
    const open = () => app.store.set({ file: { name: 'same.bin' }, fileInfo: { name: 'same.bin' } });
    open();
    const cc = installCommandCenter(app, { navigate: url => routes.push(url) }, { register() {} }, host, () => null);
    const form = host.querySelector('.ui-command-center');
    const list = host.querySelector('.ui-command-results');
    cc.input.focus();
    cc.input.value = '> settings';
    await cc.input.dispatchEvent('input');
    t.mock.timers.tick(80);
    assert.ok(list.children.length);
    app.store.set({ symbolsReady: true });
    assert.equal(cc.input.value, '> settings');
    open();
    assert.equal(cc.input.value, '');
    assert.equal(form.dataset.intent, 'empty');
    assert.equal(list.hidden, true);
    assert.equal(list.children.length, 0);
    assert.equal(cc.input.getAttribute('aria-activedescendant'), null);
    await form.dispatchEvent('submit');
    assert.deepEqual(routes, []);

    cc.input.value = '> settings';
    const pending = form.dispatchEvent('submit');
    open();
    cc.input.value = 'new query';
    await pending;
    assert.deepEqual(routes, []);
    assert.equal(cc.input.value, 'new query');
    cc.destroy();
  } finally {
    dom.restore();
  }
});

test('REG-OMNIBOX-DISMISS: Escape, an outside tap and a screen change close the list for good', async (t) => {
  const dom = setupMockDom();
  try {
    const { installCommandCenter } = await import('../../js/ui/product-base.js');
    t.mock.timers.enable({ apis: ['setTimeout'] });
    const host = new MockElement();
    const routes = [];
    const cc = installCommandCenter(createSyntheticApp([]), { navigate: url => routes.push(url) }, { register() {} }, host, () => null);
    const list = host.querySelector('.ui-command-results');
    const key = (extra) => cc.input.dispatchEvent({ type: 'keydown', key: 'Escape', preventDefault() {}, ...extra });
    const type = async (value) => { cc.input.value = value; await cc.input.dispatchEvent('input'); t.mock.timers.tick(80); };
    const open = async () => { cc.input.focus(); await type('> settings'); assert.equal(list.hidden, false); };

    // The composition ends after the key press and empties the field.
    await open();
    await key({ isComposing: true });
    assert.equal(list.hidden, true, 'during composition');
    await type('');
    assert.equal(list.hidden, true, 'the cancelled composition does not open the recent places');
    await cc.input.dispatchEvent('keyup');
    await type('> settings');
    assert.equal(list.hidden, false, 'typing on opens it again');
    await key({ key: 'Process', code: 'Escape', keyCode: 229 });
    assert.equal(list.hidden, true, 'an input method that hides the key name');

    // Text stays for editing after one press; the second leaves the field.
    await cc.input.dispatchEvent('keyup');
    await open();
    await key();
    assert.equal(list.hidden, true);
    assert.equal(document.activeElement, cc.input);
    await key();
    assert.notEqual(document.activeElement, cc.input);
    cc.input.focus();
    await type('');
    await key();
    assert.notEqual(document.activeElement, cc.input, 'nothing typed: one press gives the title back');

    await open();
    cc.dismiss();
    assert.equal(list.hidden, true, 'another screen');
    assert.notEqual(document.activeElement, cc.input);

    // Enter is still being resolved when the reader opens another screen.
    cc.input.value = 'nothing named so';
    const pending = host.querySelector('.ui-command-center').dispatchEvent('submit');
    cc.dismiss();
    await pending;
    assert.deepEqual(routes, []);
    cc.destroy();
  } finally {
    dom.restore();
  }
});

test('REG-OMNIBOX-LOADING: a pending jump retires before or after the replacement file arrives', async () => {
  const dom = setupMockDom();
  try {
    const { installCommandCenter } = await import('../../js/ui/product-base.js');
    const { Store } = await import('../../js/state.js');
    const app = createSyntheticApp([]);
    const host = new MockElement();
    const routes = [];
    app.store = new Store();
    const publish = () => app.store.set({ file: {}, fileInfo: { name: 'next.bin' } });
    publish();
    const cc = installCommandCenter(app, { navigate: url => routes.push(url) }, { register() {} }, host, () => null);
    const form = host.querySelector('.ui-command-center');
    for (const publishFirst of [false, true]) {
      let started, release;
      const scanning = new Promise(resolve => { started = resolve; });
      app.ensureStrings = () => new Promise(resolve => { release = resolve; started(); });
      cc.input.value = 'calc_dama';
      const pending = form.dispatchEvent('submit');
      await scanning;
      app.store.set({ fileLoading: true });
      if (publishFirst) publish();
      release([]);
      await pending;
      assert.deepEqual(routes, []);
      if (!publishFirst) publish();
      app.store.set({ fileLoading: false });
      assert.equal(cc.input.value, '');
    }
    app.ensureStrings = async () => [];
    app.store.set({ fileLoading:true });
    cc.input.value = 'calc_dama';
    await form.dispatchEvent('submit');
    assert.deepEqual(routes, [], 'Enter while opening cannot navigate the previous binary');
    app.store.set({ fileLoading:false });
    await form.dispatchEvent('submit');
    assert.deepEqual(routes, ['/function/8192/pseudocode']);
    cc.destroy();
  } finally {
    dom.restore();
  }
});

test('omnibox saved labels: match displayed ID prefixes as well as compact forms', async () => {
  const { bookmarkLabel } = await import('../../js/ui/product-base.js');
  const rows = [{ addr: '0042' }, { addr: 43n, name: 'Citrus' }, { addr: 42 }, { addr: 0x20000000000001n }];
  const saved = async (query) => {
    const { items } = await buildOmniboxCandidates({}, query, { bookmarkListOf: () => rows, bookmarkLabel });
    return items.filter(item => item.kind === 'saved').map(item => [item.addr, item.title]);
  };
  const shown = await saved('');
  assert.deepEqual(shown.map(([id]) => id), [42n, 43n, 0x20000000000001n]);
  assert.match(shown[0][1], /0x0000002A$/);
  assert.equal(shown[1][1], 'Citrus');
  for (const q of ['0x0000002', '0X0000002', '0000002']) {
    assert.deepEqual(await saved(q), shown.slice(0, 2), q);
  }
  assert.deepEqual(await saved('0x2'), shown);
  assert.deepEqual(await saved('0x0000009'), []);
});

test('omnibox saved labels: padded IDs fill spare slots without displacing direct matches', async () => {
  const query = '0x0000002';
  const padded = Array.from({ length: 10 }, (_, i) => ({ addr: 32 + i, name: 'row-' + i }));
  const direct = Array.from({ length: 10 }, (_, i) => ({
    addr: 90 + i, ...[{ name: query }, { note: query }, { tags: [query] }][i % 3],
  }));
  const candidates = async rows => (await buildOmniboxCandidates({}, query, {
    bookmarkListOf: () => rows, parseAddressInput: () => 2n,
  })).items;
  for (const count of [0, 1, 8, 9, 10]) {
    const matches = direct.slice(0, count);
    const items = await candidates([...padded, ...matches]);
    const expected = [2n, ...matches.map(r => BigInt(r.addr)), ...padded.map(r => BigInt(r.addr))];
    assert.deepEqual(items.map(item => item.addr), expected.slice(0, 10), 'direct hits: ' + count);
  }
  const items = await candidates([...padded, { addr: '32', name: query }]);
  assert.equal(items[1].title, query);
  assert.equal(items.filter(item => item.addr === 32n).length, 1);
});
