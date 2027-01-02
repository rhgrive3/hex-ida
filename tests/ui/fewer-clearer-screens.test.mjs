/*
 * P7 "fewer, clearer screens": the assembly is a function tab, references of a
 * function have one home (the 呼び出し tab, callers first), every label for one
 * place is the same word, the 解析 sheet lists only tools that live nowhere
 * else, and route overrides are in place before the first route renders.
 */
import assert from 'node:assert/strict';
import test from 'node:test';
import fs from 'node:fs';
import { findEntryPaths } from '../../js/analysis/entry-paths.js';
import { FUNCTION_TABS, functionTabPath } from '../../js/ui/registry.js';
import { FUNCTION_VIEWS } from '../../js/ui/next-views.js';

const read = (p) => fs.readFileSync(new URL('../../' + p, import.meta.url), 'utf8');


class MockClassList {
  constructor(el) { this.el = el; this.set = new Set(); }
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
    this.classList = new MockClassList(this);
    this.attributes = new Map();
    this.style = { setProperty() {}, getPropertyValue() { return ''; } };
    this.dataset = {};
    this.id = '';
    this.hidden = false;
    this.disabled = false;
    this._textContent = '';
    this.isConnected = true;
  }
  get childNodes() { return this.children; }
  set className(v) {
    this.classList.set = new Set(String(v || '').split(/\s+/).filter(Boolean));
  }
  get className() { return [...this.classList.set].join(' '); }
  set textContent(v) {
    this._textContent = String(v ?? '');
    this.children = [];
  }
  get textContent() {
    if (this.children.length) return this.children.map((c) => c.textContent).join('');
    return this._textContent;
  }
  append(...nodes) {
    for (const n of nodes) {
      if (n == null) continue;
      if (typeof n === 'string') {
        const span = new MockElement('span');
        span.textContent = n;
        span.parentNode = this;
        this.children.push(span);
      } else if (n.tagName === '#FRAGMENT') {
        const moved = n.children.splice(0);
        for (const c of moved) { c.parentNode = this; this.children.push(c); }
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
  replaceChildren(...nodes) {
    for (const child of this.children) child.parentNode = null;
    this.children = [];
    this._textContent = '';
    this.append(...nodes);
  }
  remove() {
    if (!this.parentNode) return;
    const idx = this.parentNode.children.indexOf(this);
    if (idx >= 0) this.parentNode.children.splice(idx, 1);
    this.parentNode = null;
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
    for (const fn of [...(this.listeners.get(event.type) || [])]) fn(event);
  }
  click() { this.dispatchEvent({ type: 'click', target: this, preventDefault() {} }); }
  setAttribute(k, v) { this.attributes.set(k, String(v)); }
  getAttribute(k) { return this.attributes.get(k) ?? null; }
  querySelector(sel) { return this.querySelectorAll(sel)[0] ?? null; }
  querySelectorAll(sel) {
    const out = [];
    const cls = sel.startsWith('.') ? sel.slice(1) : null;
    const walk = (node) => {
      for (const child of node.children) {
        if ((cls && child.classList.contains(cls)) || (!cls && child.tagName === sel.toUpperCase())) {
          out.push(child);
        }
        walk(child);
      }
    };
    walk(this);
    return out;
  }
  focus() {}
  blur() {}
}

function setupMockDom() {
  const prevDoc = globalThis.document;
  const prevWin = globalThis.window;
  const prevRaf = globalThis.requestAnimationFrame;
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
    addEventListener() {},
    removeEventListener() {},
  };
  globalThis.document = mockDoc;
  globalThis.window = mockWin;
  globalThis.requestAnimationFrame = (fn) => setTimeout(fn, 0);
  return {
    body,
    restore() {
      globalThis.document = prevDoc;
      globalThis.window = prevWin;
      globalThis.requestAnimationFrame = prevRaf;
    },
  };
}


const flush = () => new Promise((r) => setTimeout(r, 15));

test('assembly is a function tab between 疑似C and フロー, and opens the code view', () => {
  const ids = FUNCTION_TABS.map((t) => t.id);
  assert.deepEqual(ids.slice(0, 4), ['overview', 'pseudocode', 'assembly', 'flow']);
  assert.equal(FUNCTION_TABS.find((t) => t.id === 'assembly').label, 'アセンブリ');
  assert.equal(functionTabPath(4096n, 'assembly'), '/code/4096?mode=asm');
  assert.equal(functionTabPath(4096n, 'assembly', { lineAddress: 4100n }), '/code/4100?mode=asm', 'the selected pseudo-C line is kept');
  assert.equal(functionTabPath(4096n, 'flow'), '/function/4096/flow');
  assert.equal(functionTabPath('4096', 'nope'), '/function/4096/overview');
});

test('explicit assembly fallbacks and the Space toggle carry their view intent; numeric links stay generic', () => {
  const base = read('js/ui/product-base.js');
  // The third Assembly action covers an ARM64 refusal without a JS retry.
  // 'Show it' stood in a toast. REG-PRESS-ANSWER (function-press-sync.browser.mjs)
  // answers in the bar under the code, whose chip uses onOpenInstruction below.
  for (const [label, count] of [['Read the assembly', 1], ['Open in Assembly', 3]]) {
    const entries = [...base.matchAll(new RegExp("'" + label + "'", 'g'))];
    assert.equal(entries.length, count, label);
    for (const entry of entries) assert.match(base.slice(entry.index, entry.index + 190), /router\.navigate\(functionTabPath\((?:addr|a), 'assembly'\)\)/);
  }
  assert.match(base, /if \(jumpAddr != null\) router\.navigate\(functionTabPath\(jumpAddr, 'assembly'\)\)/);
  assert.match(base, /onNavigate:address => router\.navigate\('\/code\/' \+ address\.toString\(\)\)/);
  assert.match(base, /onOpenInstruction:address => router\.navigate\(functionTabPath\(address, 'assembly'\)\)/);
});

test('every function tab bar uses functionTabPath, so the assembly tab never routes to a blank /function/:a/assembly', () => {
  for (const file of ['js/ui/product-base.js', 'js/ui/product-hardened.js', 'js/ui/product-evidence-hardened.js']) {
    const src = read(file);
    const bars = src.match(/tabs\(FUNCTION_TABS,[^\n]*/g) || [];
    assert.ok(bars.length > 0, file);
    for (const bar of bars) assert.doesNotMatch(bar, /'\/function\/' \+ addr|`\/function\/\$\{address/, `${file}: ${bar}`);
  }
  const base = read('js/ui/product-base.js');
  // A typed /function/:a/assembly lands on the code view.
  assert.match(base, /route\.params\.tab === 'assembly'[\s\S]{0,600}functionTabPath\(addr, unknownTab \? 'overview' : 'assembly'\)/);
});

test('duplicate assembly and Xrefs entry points are gone from the function screen', () => {
  const base = read('js/ui/product-base.js');
  const hardened = read('js/ui/product-hardened.js');
  for (const [name, src] of [['product-base', base], ['product-hardened', hardened]]) {
    assert.doesNotMatch(src, /label: text\('逆アセンブル', 'Disassembly'\)/, `${name}: ••• 逆アセンブル item`);
    assert.doesNotMatch(src, /label: text\('参照元を見る \(Xrefs\)'/, `${name}: ••• Xrefs item`);
  }
  assert.doesNotMatch(hardened, /text\('関連ビュー', 'Related views'\)/, 'overview no longer repeats the tabs as a card');
  assert.doesNotMatch(base, /uiButton\(text\('アセンブリへ'|const asmBtn = uiButton/, 'pseudo-C toolbar has no assembly button');
  assert.match(base, /const extraToolbarActions = \[copyBtn, findBtn, xrefsBtn\];/);
  // The pseudo-C 参照元 button goes to the calls tab, like the X key.
  assert.match(base, /const functionXrefsButton = \(\) => \{[\s\S]{0,200}router\.navigate\(functionTabPath\(addr, 'calls'\)\)/);
});

test('the 呼び出し tab shows the callers and callees lists before the graph', () => {
  const base = read('js/ui/product-base.js');
  const body = base.slice(base.indexOf('const renderCalls = async () => {'), base.indexOf('const renderEvidence = (res) => {'));
  // The lists and the entry paths share one box since the drawing fills the
  // window (REG-FUNCTION-FRAME, function-overview.browser.mjs): they scroll beside it. The
  // reading order is unchanged.
  assert.ok(body.indexOf('side.append(listsGrid, origin.root)') > 0, 'lists first, then entry paths');
  const appendAt = body.indexOf('shell.append(side, callsActions, graphWrap, legend)');
  assert.ok(appendAt > 0, 'then depth controls and graph');
  assert.ok(body.indexOf('disposeGraphWraps();') > appendAt, 'the visible graph stays live throughout construction');
  assert.equal((body.match(/shell\.append\(/g) || []).length, 1, 'one append, in reading order');
  assert.doesNotMatch(body, /すべての参照元 \(Xrefs\)|どこから来る？/);
});

test('REG-CALLS-TABLE: a pending table lookup never blocks the graph or changes the caller count', async () => {
  const { runInNewContext } = await import('node:vm');
  const { setImmediate:tick } = await import('node:timers/promises');
  const { findEntryPaths } = await import('../../js/analysis/entry-paths.js');
  const { callGraph } = await import('../../js/graphview-base.js');
  const { h, card, uiButton, loadingState, listRow } = await import('../../js/ui/primitives.js');
  const base = read('js/ui/product-base.js');
  const body = base.slice(base.indexOf('let callDepth = 1;'), base.indexOf('const renderEvidence = (res) => {'));
  const dom = setupMockDom();
  try {
    const addr = 0x4000n;
    const program = {
      functionRange:start => ({ start, end:start + 16n }),
      callersOf:() => [], calleesOf:() => [{ addr:0x5000n, count:1 }],
    };
    for (const scenario of ['pointer', 'aborted', 'failed', 'provider-error', 'unsupported', 'partial', 'partial-empty']) {
      const partial = scenario.startsWith('partial');
      const empty = scenario === 'partial-empty';
      program.graphCompleteness = { supported:true, callsComplete:!partial };
      if (empty) program.calleesOf = () => [];
      const tab = new AbortController(), content = new MockElement(), pending = Promise.withResolvers();
      let request;
      const app = { program, ensureProgram:async () => program,
        analysisQueries:{ snapshot:async () => ({}), xrefs:(_snapshot, _addr, page) => { request = page; return pending.promise; } } };
      const render = runInNewContext(body + '\nrenderCalls', {
        app, content, addr, text:(_ja,en) => en, h, card, uiButton, loadingState, listRow, callGraph,
        tabRenderScope:{ spawn:() => tab.signal }, viewCurrent:() => true, routeSignal:tab.signal,
        findEntryPaths, ja:() => false, functionName:(_app, a) => String(a),
        safeBigInt:BigInt, addressText:String, callSubtitle:(_app, a) => String(a), disposeGraphWraps() {}, trackGraphWrap:node => node,
        graphViewKey:() => 'calls', graphLegend:() => new MockElement(), recordFallback() {},
        programAutoWasm:() => false, renderGraph:(_nodes, edges) => h('div', 'graph', 'edges=' + edges.length),
      });
      const ready = render();
      await tick();
      assert.match(content.textContent, empty ? /Callees \(0\)/ : /Callees \(1\)/);
      assert.match(content.textContent, empty ? /edges=0/ : /edges=1/);
      assert.equal(request?.dataPointersOnly, true);
      if (partial) {
        assert.match(content.textContent, /call index is incomplete/i);
        assert.doesNotMatch(content.textContent, /No direct callers confirmed|No callers found|No callees found|No path from a known entry point/);
      } else assert.match(content.textContent, /No direct callers confirmed/);
      const before = content.textContent;
      if (scenario === 'aborted') tab.abort();
      if (scenario === 'failed') pending.reject(new Error('table unavailable'));
      else if (scenario === 'provider-error' || scenario === 'unsupported') {
        pending.resolve({ value:[], status:{ completeness:'unsupported',
          reason:scenario === 'provider-error' ? 'data-references-failed' : 'data-references-unavailable' } });
      }
      else pending.resolve({ value:[{ kind:'reference', site:7n }, { kind:'data-pointer', site:0x6000n }] });
      await ready;
      await tick();
      assert.match(content.textContent, /Callers \(0\)/);
      assert.match(content.textContent, empty ? /edges=0/ : /edges=1/);
      if (scenario === 'pointer' || partial) {
        assert.match(content.textContent, /A table points.*24576/);
        assert.equal(content.textContent.split('24576').length - 1, 1);
      }
      if (scenario === 'aborted') assert.equal(content.textContent, before);
      if (scenario === 'failed' || scenario === 'provider-error') assert.match(content.textContent, /Data references could not be checked/);
      if (scenario === 'unsupported') assert.equal(content.textContent, before);
    }
  } finally { dom.restore(); }
});

test('参照元 rows name the caller as function+offset even when the function end is not proven', async () => {
  const dom = setupMockDom();
  try {
    const { showXrefs } = await import('../../js/ui/panels/navigation.js');
    const app = {
      backend: { gen: 1 },
      store: (() => { const fi = { name: 'synth.bin' }; return { get: (k) => (k === 'fileInfo' ? fi : null) }; })(),
      symbols: {
        // functionAt answers only for a proven range; functionStartAt knows the owner.
        functionAt: () => null,
        functionStartAt: (a) => (a >= 0x1000n && a < 0x1100n ? 0x1000n : null),
        nameAt: (a) => (a === 0x1000n ? 'main' : (a === 0x3000n ? 'target_fn' : null)),
      },
      goToAddress() {},
      analysisQueries: {
        async snapshot() { return { snapshotId: 's1', analysisEpoch: 1 }; },
        async xrefs() {
          return {
            snapshotId: 's1', analysisEpoch: 1, completeness: 'complete',
            value: [{ site: 0x1010n, kind: 'call' }],
            page: { offset: 0, limit: 400, returned: 1, total: 1, next: null },
          };
        },
      },
    };
    showXrefs(app, 0x3000n);
    await flush();
    const listEl = dom.body.querySelector('.list');
    assert.ok(listEl, 'results list rendered');
    assert.equal(listEl.children.length, 1);
    assert.match(listEl.children[0].textContent, /main\+0x10/, listEl.children[0].textContent);
    assert.match(dom.body.textContent, /参照元: target_fn|Xrefs: target_fn/, 'the sheet says whose references these are');
  } finally {
    dom.restore();
  }
});

test('one word per place: next-views buttons say what the tabs say', () => {
  const tabLabel = Object.fromEntries(FUNCTION_TABS.map((t) => [t.id, t]));
  const views = Object.fromEntries(FUNCTION_VIEWS.map((v) => [v.id, v]));
  for (const [viewId, tabId] of [['report', 'overview'], ['pseudocode', 'pseudocode'], ['flow', 'flow'], ['calls', 'calls'], ['evidence', 'evidence'], ['assembly', 'assembly']]) {
    assert.equal(views[viewId].ja, tabLabel[tabId].label, viewId);
    assert.equal(views[viewId].en, tabLabel[tabId].labelEn, viewId);
  }
  const base = read('js/ui/product-base.js');
  assert.doesNotMatch(base, /text\('疑似C', 'Pseudocode'\)/, 'copy feedback uses Pseudo-C like the tab');
  assert.doesNotMatch(base, /text\('参照元を見る[ （(]+X[)）]'|この文字列の参照元を見る|すべての参照元 \(Xrefs\)/, 'Xrefs actions use one label');
  assert.match(base, /screen\(text\('調べる', 'Investigate'\)/, 'the 調べる screen is called 調べる');
});

test('help lists the Y, Shift+S and Shift+E shortcuts', () => {
  const src = read('js/ui/secondary.js');
  const list = src.slice(src.indexOf('const shortcutItems = ['), src.indexOf('for (const [keys, ja, en] of shortcutItems)'));
  for (const key of ["'Y'", "'Shift+S'", "'Shift+E'", "'Space'", "'X'"]) assert.ok(list.includes(`[${key},`), key);
});

test('the 解析 sheet lists only tools with no other home, without badges', async () => {
  const dom = setupMockDom();
  try {
    const { setLang } = await import('../../js/i18n.js');
    setLang('ja');
    const { showTools } = await import('../../js/tools.js');
    showTools({ store: { get: () => null }, symbols: null, viewer: null });
    const sheetText = dom.body.textContent;
    for (const dup of ['自動解析', '目的から探す', '逆コンパイル', 'CFG（処理の流れ図）', 'コールグラフ（呼び出し関係図）', 'リネーム・メモ']) {
      assert.ok(!sheetText.includes(dup), `duplicate of a tab or menu: ${dup}`);
    }
    for (const jargon of ['canonical', 'projection', 'edge', 'Query層']) assert.ok(!sheetText.includes(jargon), jargon);
    for (const badge of ['事実', '推定', '参考']) {
      assert.ok(![...dom.body.querySelectorAll('*')].some((node) => node.textContent.trim() === badge), badge);
    }
    for (const keep of ['構造体を推定', 'パッチの一覧', 'スクリプト', 'プラグイン', 'IL2CPP', 'RTTI', 'グローバル変数', 'インポート']) {
      assert.ok(sheetText.includes(keep), keep);
    }
  } finally {
    dom.restore();
  }
});

test('route overrides are installed before the router renders its first route', () => {
  const base = read('js/ui/product-base.js');
  assert.match(base, /if \(typeof beforeStart === 'function'\) beforeStart\(\{ router, actions \}\);\s*router\.start\(\);/);
  const product = read('js/ui/product.js');
  assert.doesNotMatch(product, /ProductRouter\.prototype\.start\s*=/, 'no prototype patch that draws results a first time');
  const hardened = read('js/ui/product-hardened.js');
  assert.match(hardened, /export function installHardenedProductUI\(app, \{ beforeStart \} = \{\}\) \{\s*return installBaseProductUI\(app, \{\s*beforeStart: \(installed\) => \{\s*wrapHardenedRoutes\(app, installed\);/);
  const ux = read('js/ux.js');
  assert.match(ux, /installProductUI\(window\.__app, \{\s*beforeStart: \(installed\) => installCanonicalProductEvidence\(window\.__app, installed\),/);
});

test('REG-X64-CALLS (#10315): only decoded direct calls in proven ranges contribute partial edges', async () => {
  const { runInNewContext } = await import('node:vm');
  const { createCapstoneX86Session } = await import('../phase5/helpers/capstone-session.mjs');
  const { X86_64_ARCHITECTURE } = await import('../../js/targets/architecture/index.js');
  const { SymbolIndex } = await import('../../js/symbols.js');
  const { callGraph } = await import('../../js/graphview-base.js');
  const { h, card, uiButton, loadingState, emptyState, listRow } = await import('../../js/ui/primitives.js');
  const base = read('js/ui/product-base.js');
  const body = base.slice(base.indexOf('let callDepth = 1;'), base.indexOf('const renderEvidence = (res) => {'));
  const decoder = await createCapstoneX86Session();
  const dom = setupMockDom();
  try {
    const addr = 0x4000n, bytes = new Uint8Array(96);
    bytes.set([0xe8, 0xfb, 0x0f, 0, 0, 0xc3]); // call 0x5000
    bytes.set([0x48, 0xb8, 0xe8, 0xe9, 0xff, 0xff, 0xff, 0, 0, 0, 0xc3], 16); // movabs, fake call at 0x4012
    bytes.set([0xe8, 0xdb, 0xff, 0xff, 0xff, 0xc3], 32); // call 0x4000
    bytes.set([0xe8, 0xcb, 0xff, 0xff, 0xff, 0xc3], 48); // no proven extent
    bytes.set([0xc3, 0xe8, 0xaa, 0xff, 0xff, 0xff], 80); // data after ret
    const regions = [{ id:'text', vmAddr:addr, size:BigInt(bytes.length), exec:true }];
    for (const scenario of ['manual', 'unknown-end', 'abort', 'automatic']) {
      const funcs = [addr, 0x4010n, 0x4020n, 0x4030n, 0x4040n, 0x4050n];
      const funcEnds = [scenario === 'unknown-end' ? null : addr + 6n, 0x401bn, 0x4026n, null, 0x4041n, 0x4056n];
      const symbols = new SymbolIndex({ funcs, funcEnds, regions });
      const tab = new AbortController(), content = new MockElement(), requests = [];
      const app = { symbols, ensureProgram:async () => ({ unsupported:true }), store:{ get:() => regions },
        backend:{
          readAt:async () => ({ found:true, bytes }),
          disassembleAt:async (start, { length, signal }) => {
            requests.push([start, length, signal]);
            if (scenario === 'abort') tab.abort();
            if (start === 0x4040n) throw new Error('unreadable neighbour');
            const offset = Number(start - addr);
            return { instructions:decoder.decode(bytes.slice(offset, offset + length), start) };
          },
        } };
      const render = runInNewContext(body + '\nrenderCalls', {
        app, content, addr, text:(_ja,en) => en, h, card, uiButton, loadingState, emptyState, listRow, callGraph,
        tabRenderScope:{ spawn:() => tab.signal }, viewCurrent:() => true, routeSignal:tab.signal,
        findEntryPaths, ja:() => false, functionName:(_app, a) => a.toString(16),
        safeBigInt:a => a == null ? null : BigInt(a), addressText:String, callSubtitle:(_app, a) => String(a),
        disposeGraphWraps() {}, trackGraphWrap:node => node, graphViewKey:() => 'calls', graphLegend:() => new MockElement(),
        recordFallback() {}, architectureOf:() => 'x86_64', X86_64_ARCHITECTURE,
        programAutoWasm:() => scenario === 'automatic', renderGraph:(_nodes, edges) => h('div', 'graph', 'edges=' + edges.length),
      });
      await render();
      if (scenario === 'automatic') {
        assert.equal(requests.length, 0);
        assert.match(content.textContent, /Call graph unsupported/);
      } else if (scenario === 'abort') {
        assert.deepEqual(requests, [[addr, 6, tab.signal]]);
        assert.doesNotMatch(content.textContent, /Callers|Callees/);
      } else {
        assert.match(content.textContent, /Callers \(1\).*4020/);
        assert.match(content.textContent, /call index is incomplete/i);
        assert.match(content.textContent, scenario === 'manual' ? /Callees \(1\).*5000.*edges=2/ : /Callees \(0\).*function end is unknown.*edges=1/);
        assert.ok(requests.every(([start, length, signal]) => start + BigInt(length) === funcEnds[funcs.indexOf(start)] && signal === tab.signal));
      }
    }
  } finally { dom.restore(); decoder.close(); }
});

test('REG-CALLS-END: use a proven last function end for both Calls views without delaying preview or claiming padding', async () => {
  const { runInNewContext } = await import('node:vm');
  const { setImmediate:tick } = await import('node:timers/promises');
  const priority = await import('../../js/analysis/interactive-priority.js');
  const { ProgramIndex } = await import('../../js/program.js');
  const { SymbolIndex } = await import('../../js/symbols.js');
  const { callGraph } = await import('../../js/graphview-base.js');
  const { h, card, uiButton, loadingState, listRow } = await import('../../js/ui/primitives.js');
  const base = read('js/ui/product-base.js');
  const body = base.slice(base.indexOf('let callDepth = 1;'), base.indexOf('const renderEvidence = (res) => {'));
  const dom = setupMockDom();
  try {
    const addr = 0x4000n, end = addr + 16n;
    const region = { id:'text', vmAddr:addr, size:32n, exec:true };
    for (const scenario of ['early', 'late', 'partial', 'stale', 'other', 'outside', 'region', 'aborted', 'failed', 'new-start', 'partial-before', 'stale-during']) {
      const symbols = new SymbolIndex({ funcs:[addr], regions:[region] });
      const index = () => new ProgramIndex({
        callFrom:new BigUint64Array([addr + 4n, end]), callTo:new BigUint64Array([0x2000n, 0x3000n]),
      }, symbols, region);
      const publication = Promise.withResolvers(), proof = Promise.withResolvers();
      const retry = Promise.withResolvers();
      let requests = 0;
      const tab = new AbortController(), content = new MockElement(), graphs = [];
      const app = { symbols, programBusy:publication.promise, localCallGraph:async () => ({ program:index() }),
        validatedFunctionRange:() => ({ ok:true, start:addr, end:scenario === 'outside' ? addr + 8n : symbols.functionWindowBound(addr),
          region, reason:'function-end-unproven' }),
        analysisQueries:{ snapshot:async () => ({ snapshotId:'current' }), function:() => ++requests === 1 ? proof.promise : retry.promise } };
      const render = runInNewContext(body + '\nrenderCalls', {
        ...priority, app, content, addr, text:(_ja,en) => en, h, card, uiButton, loadingState, listRow, callGraph,
        tabRenderScope:{ spawn:() => tab.signal }, viewCurrent:() => true, routeSignal:tab.signal,
        findEntryPaths, ja:() => false, functionName:(_app, a) => String(a),
        safeBigInt:BigInt, addressText:String, callSubtitle:(_app, a) => String(a), disposeGraphWraps() {}, trackGraphWrap:node => node,
        graphViewKey:() => 'calls', graphLegend:() => new MockElement(), recordFallback() {},
        renderGraph:(_nodes, edges) => { graphs.push(edges.map(e => e.to)); return new MockElement(); },
      });
      await render();
      assert.match(content.textContent, /Indexing is in progress/);
      let full = index();
      if (scenario === 'partial-before' || scenario === 'stale-during') {
        // The preview renders before the VM resumes from the async snapshot.
        await tick();
        assert.equal(requests, 1);
        if (scenario === 'partial-before') {
          proof.resolve({ snapshotId:'current', completeness:'partial' });
          await tick();
          assert.equal(requests, 1, 'no busy retry before full publication');
          publication.resolve(full);
        } else {
          publication.resolve(full);
          await tick();
          assert.equal(requests, 1, 'the preview proof is still running');
          proof.reject(Object.assign(new Error('stale'), { name:'AnalysisSnapshotStaleError' }));
        }
        await tick();
        assert.equal(requests, 2, 'one fresh proof on the published index');
        retry.resolve({ snapshotId:'current', completeness:'complete',
          value:{ startAddress:addr, endAddress:end, completeness:{ complete:true, provenEnd:end, regionId:region.id } } });
        await tick();
        assert.deepEqual(graphs.at(-1), ['8192']);
        assert.match(content.textContent, /Callees \(1\)/);
        assert.doesNotMatch(content.textContent, /function end|12288/i);
        assert.equal(requests, 2, 'success does not launch another query');
        continue;
      }
      if (scenario !== 'early' && scenario !== 'new-start') { publication.resolve(full); await tick(); }
      if (scenario === 'aborted') tab.abort();
      if (scenario === 'failed') proof.reject(new Error('unavailable'));
      else proof.resolve({
        snapshotId:scenario === 'stale' ? 'old' : 'current', completeness:scenario === 'partial' ? 'partial' : 'complete',
        value:{ startAddress:scenario === 'other' ? addr + 4n : addr, endAddress:end,
          completeness:{ complete:true, provenEnd:end, regionId:scenario === 'region' ? 'other' : region.id } },
      });
      await tick();
      const valid = scenario === 'early' || scenario === 'late';
      assert.deepEqual(graphs.at(-1), valid || scenario === 'new-start' ? ['8192'] : [], scenario);
      if (scenario === 'new-start') {
        // #10211: discovery gives the call at 0x4004 its own owner.
        // The earlier proof up to 0x4010 cannot cross the new boundary.
        symbols.addFunctions([addr + 4n], { source:'heuristic', confirmed:false });
        full = index();
        assert.equal(symbols.functionWindowBound(addr), addr + 4n);
        assert.equal(full.calleesOf(addr, null).length, 0);
        publication.resolve(full);
        await tick();
        assert.deepEqual(graphs.at(-1), [], 'the full graph excludes the neighbouring call');
        assert.match(content.textContent, /Callees \(0\)/);
      }
      if (scenario === 'early') { publication.resolve(full); await tick(); }
      assert.doesNotMatch(content.textContent, /No callees found|12288/);
      assert.match(content.textContent, valid ? /Callees \(1\)/ : /function end/i);
      content.querySelectorAll('button').find(button => button.dataset.depth === '2').click();
      assert.deepEqual(graphs.at(-1), valid ? ['8192'] : [], scenario);
      assert.equal(full.functionRange(addr).end, null);
    }
  } finally { dom.restore(); }
});

test('REG-CALLS-RETRY: Calls keeps the preview until the retried graph publishes and respects tab and route changes', async () => {
  const { runInNewContext } = await import('node:vm');
  const { setImmediate:tick } = await import('node:timers/promises');
  const { ensureCurrentProgram } = await import('../../js/analysis/shared-app-artifacts.js');
  const priority = await import('../../js/analysis/interactive-priority.js');
  const base = read('js/ui/product-base.js');
  const body = base.slice(base.indexOf('let callDepth = 1;'), base.indexOf('const renderEvidence = (res) => {'));
  const dom = setupMockDom();
  try {
    const { h, card, uiButton, loadingState, listRow } = await import('../../js/ui/primitives.js');
    for (const change of ['none', 'tab', 'route', 'failure', 'late-draw-error', 'draw-error', 'append-error', 'commit-error']) {
      const first = Promise.withResolvers(), retry = Promise.withResolvers();
      const tab = new AbortController(), content = new MockElement(), rendered = [];
      const local = {}, full = { __hexAutoWasm:true };
      const wrappers = new Set(), failures = [];
      let clicks = 0, draws = 0, disposals = 0;
      if (change === 'commit-error') {
        const replace = content.replaceChildren.bind(content);
        content.replaceChildren = (...nodes) => {
          if (draws === 2) throw new Error('DOM replacement failed');
          replace(...nodes);
        };
      }
      let attempts = 0, active = true, strict, refreshedStrict;
      // #10211 / #10214: the preview has no cross-region authority. A
      // delayed pointer lookup must not attach to a superseded depth.
      const pending = Promise.withResolvers();
      let lookups = 0;
      const app = {
        analysisQueries:{
          snapshot:async () => ({}),
          xrefs:async () => ++lookups === 1 ? pending.promise : { value:[{ kind:'data-pointer', site:0x4000n }] },
        },
        localCallGraph:async (_addr, options) => { strict = options.autoWasm; return { program:local }; },
        ensureProgram(options) {
          if (this.program) {
            refreshedStrict = options.autoWasm;
            return Promise.resolve(this.program);
          }
          const request = ++attempts === 1 ? first : retry;
          this.programBusy = request.promise.finally(() => { this.programBusy = null; });
          return this.programBusy;
        },
      };
      const indexing = ensureCurrentProgram(app, { priority:'background', autoWasm:true });
      const render = runInNewContext(body + '\nrenderCalls', {
        ...priority, app, content, addr:0x1000n, text:(_ja,en) => en, card, uiButton, loadingState, listRow, addressText:String,
        h(tag, cls, ...rest) {
          const node = h(tag, cls, ...rest);
          if (change === 'append-error' && cls === 'ui-graph-shell' && draws === 1) {
            node.append = () => { throw new Error('shell assembly failed'); };
          }
          return node;
        },
        tabRenderScope:{ spawn:() => tab.signal }, viewCurrent:() => active, routeSignal:tab.signal,
        callGraph:program => {
          if (change === 'draw-error' && program === full) throw new Error('render failed');
          rendered.push(program);
          return { nodes:[], edges:[] };
        },
        findEntryPaths, ja:() => false, functionName:() => 'main',
        disposeGraphWraps() { for (const node of wrappers) node.dispose(); wrappers.clear(); },
        trackGraphWrap(node) { wrappers.add(node); return node; },
        graphViewKey:() => 'calls', graphLegend:() => new MockElement(),
        recordFallback:reason => failures.push(reason),
        renderGraph() {
          if (++draws === 2 && change === 'late-draw-error') throw new Error('late draw failed');
          const wrap = new MockElement();
          const click = () => { clicks++; };
          wrap.addEventListener('click', click);
          wrap.dispose = () => { disposals++; wrap.removeEventListener('click', click); };
          return wrap;
        },
      });
      await render();
      assert.match(content.textContent, /Indexing is in progress/);
      assert.equal(lookups, 0);
      assert.doesNotMatch(content.textContent, /No direct callers confirmed/);
      const [previewWrap] = wrappers;
      assert.ok(content.children[0].children.includes(previewWrap));
      first.reject(Object.assign(new Error('stale shared program symbols'), { stale:true }));
      await tick();
      assert.equal(attempts, 2);
      assert.match(content.textContent, /Indexing is in progress/);
      assert.equal(strict, true);
      if (change === 'tab') tab.abort();
      if (change === 'route') active = false;
      if (change === 'failure') {
        retry.reject(new Error('failed scan'));
        await assert.rejects(indexing, /failed scan/);
      } else {
        app.program = full;
        retry.resolve(full);
        await indexing;
      }
      await tick();
      assert.deepEqual(rendered, ['none', 'late-draw-error', 'append-error', 'commit-error'].includes(change) ? [local, full] : [local]);
      assert.equal(disposals, ['none', 'append-error', 'commit-error'].includes(change) ? 1 : 0);
      assert.equal(wrappers.size, 1);
      previewWrap.click();
      assert.equal(clicks, change === 'none' ? 0 : 1);
      assert.equal(wrappers.has(previewWrap), change !== 'none');
      if (change === 'none') {
        assert.equal(refreshedStrict, undefined, 'publication refresh must not start another request');
        assert.equal(rendered[1], full, 'render the originating strict publication directly');
        assert.doesNotMatch(content.textContent, /Showing local results/);
        const oldShell = content.children[0];
        content.querySelectorAll('button').find(button => button.dataset.depth === '2').click();
        assert.equal(rendered[2], full, 'depth changes retain the bound publication');
        assert.equal(refreshedStrict, undefined);
        pending.resolve({ value:[{ kind:'data-pointer', site:0x3000n }] });
        await tick();
        assert.equal(lookups, 2);
        assert.doesNotMatch(oldShell.textContent, /Data pointer/);
        assert.match(content.textContent, /Data pointer/);
        assert.match(content.textContent, /16384/);
        assert.doesNotMatch(content.textContent, /12288/);
        await render();
        assert.equal(refreshedStrict, true);
        assert.doesNotMatch(content.textContent, /Showing local results/);
        app.program = { __hexAutoWasm:false };
        await render();
        assert.equal(refreshedStrict, false, 'manual graph stays usable without WASM');
      }
      if (change === 'failure') {
        assert.match(content.textContent, /full index is unavailable/);
        assert.match(content.textContent, /Callers \(0\)/);
        assert.deepEqual(failures, []);
      }
      if (change.endsWith('-error')) {
        assert.match(content.textContent, /could not draw the full call graph/i);
        assert.doesNotMatch(content.textContent, /full index is unavailable/);
        assert.match(content.textContent, /Callers \(0\)/);
        assert.deepEqual(failures, ['product-base:calls-draw']);
        assert.ok(content.children[0].children.includes(previewWrap));
      }
    }
  } finally { dom.restore(); }
});

for (const autoWasm of [false, true]) {
  test(`REG-CALLS-PARTIAL: ${autoWasm ? 'automatic' : 'manual'} failed region cannot erase known edges on publication or depth change`, async () => {
    const { runInNewContext } = await import('node:vm');
    const { setImmediate:tick } = await import('node:timers/promises');
    const { installDemandDrivenAnalysis } = await import('../../js/analysis/demand-driven-runtime.js');
    const { installSharedAppArtifacts, ensureCurrentProgram } = await import('../../js/analysis/shared-app-artifacts.js');
    const priority = await import('../../js/analysis/interactive-priority.js');
    const { callGraph } = await import('../../js/graphview-base.js');
    const { h, card, uiButton, loadingState, listRow } = await import('../../js/ui/primitives.js');
    const base = read('js/ui/product-base.js');
    const body = base.slice(base.indexOf('let callDepth = 1;'), base.indexOf('const renderEvidence = (res) => {'));
    const dom = setupMockDom();
    try {
      const addr = 0x1000n;
      const region = { id:'text', section:'__text', exec:true, vmAddr:addr, size:16n, fileOffset:0n };
      const started = Promise.withResolvers(), release = Promise.withResolvers();
      const modes = [], graphs = [];
      let recovered = false;
      const app = {
        backend:{ gen:1, binaryId:'partial', async scanProgram(regionId, _report, limits) {
          modes.push(!!limits.autoWasm);
          if (!recovered && limits.analysisPriority !== 'interactive') {
            started.resolve();
            await release.promise;
            throw new Error('transient region read failure');
          }
          return { regionId, vmAddr:addr, callFrom:new BigUint64Array([addr + 4n]), callTo:new BigUint64Array([addr]), callCount:1 };
        } },
        store:new Map([['architecture','arm64'], ['regions',[region]], ['currentRegion',region]]),
        programRegions:() => [region], codeRegion:() => region, executableRegionFor:() => region,
        symbols:{ gen:0, functionStartsComplete:true, funcs:[addr], functionCount:1,
          functionAt:() => ({ start:addr, end:addr + region.size }) },
      };
      installDemandDrivenAnalysis(app);
      installSharedAppArtifacts(app);
      const signal = new AbortController().signal, content = new MockElement();
      const render = runInNewContext(body + '\nrenderCalls', {
        ...priority, app, content, addr, text:(_ja,en) => en, h, card, uiButton, loadingState, listRow, callGraph,
        tabRenderScope:{ spawn:() => signal }, viewCurrent:() => true, routeSignal:signal,
        findEntryPaths, ja:() => false, functionName:() => 'main',
        safeBigInt:BigInt, addressText:String, callSubtitle:(_app, a) => String(a), disposeGraphWraps() {}, trackGraphWrap:node => node,
        graphViewKey:() => 'calls', graphLegend:() => new MockElement(),
        renderGraph:(_nodes, edges) => { graphs.push(edges); return new MockElement(); },
      });
      const full = ensureCurrentProgram(app, { autoWasm, priority:'background' });
      await started.promise;
      await render();
      const assertLocal = () => {
        assert.match(content.textContent, /Callers \(1\)/);
        assert.match(content.textContent, /Callees \(1\)/);
        assert.doesNotMatch(content.textContent, /No callers found|No callees found|No path from a known entry point/);
        assert.equal(graphs.at(-1).length, 1);
      };
      assertLocal();
      release.resolve();
      const partial = await full;
      assert.equal(partial.graphCompleteness.callsComplete, false);
      assert.ok(partial.graphCompleteness.reasons.includes('text:program-scan-failed'));
      assert.equal(partial.callCount, 0);
      await tick();
      assertLocal();
      assert.match(content.textContent, /incomplete/i);
      content.querySelectorAll('button').find(button => button.dataset.depth === '2').click();
      assertLocal();
      assert.match(content.textContent, /incomplete/i);
      assert.equal(graphs.length, 3);
      assert.deepEqual(graphs[1], graphs[0]);
      assert.deepEqual(graphs[2], graphs[0]);
      assert.deepEqual(modes, [autoWasm, autoWasm]);
      // A fresh tab without a preview must also qualify negative results.
      await render();
      assert.match(content.textContent, /incomplete/i);
      assert.doesNotMatch(content.textContent, /No callers found|No callees found|No path from a known entry point/);
      recovered = true;
      await render();
      assert.match(content.textContent, /Callers \(1\)/);
      assert.match(content.textContent, /Callees \(1\)/);
      assert.deepEqual(graphs.at(-1), graphs[0]);
      assert.match(content.textContent, /No path from a known entry point/);
      assert.equal(app.program.graphCompleteness.callsComplete, true);
      assert.doesNotMatch(content.textContent, /incomplete|Indexing is in progress/i);
      assert.deepEqual(modes, [autoWasm, autoWasm, autoWasm, autoWasm]);
    } finally { dom.restore(); }
  });
}

for (const autoWasm of [false, true]) {
  const addr = 0x1000n, a = 0x2000n, b = 0x3000n, c = 0x4000n;
  const first = [a, addr], second = [b, addr];
  for (const [scenario, local, published, expected, complete = false] of [
    ['empty local', [], [second], [second]],
    ['overlapping callers', [first], [first, second], [first, second]],
    ['overlapping callees', [[addr, a]], [[addr, a], [addr, b]], [[addr, a], [addr, b]]],
    ['missing local', null, [second], [second]],
    ['rejected local', 'reject', [second], [second]],
    ['complete after rejection', 'reject', [second], [second], true],
    ['authoritative replacement', [first], [second], [second], true],
    ['both directions', [[addr, a], first, [c, b]], [[addr, b], [a, c], second], [first, second, [addr, a], [addr, b]]],
  ]) {
    test(`REG-CALLS-UNION: ${autoWasm ? 'automatic' : 'manual'} ${scenario}`, async () => {
      const { runInNewContext } = await import('node:vm');
      const { setImmediate:tick } = await import('node:timers/promises');
      const priority = await import('../../js/analysis/interactive-priority.js');
      const { ProgramIndex } = await import('../../js/program.js');
      const { callGraph } = await import('../../js/graphview-base.js');
      const { h, card, uiButton, loadingState, listRow, emptyState } = await import('../../js/ui/primitives.js');
      const base = read('js/ui/product-base.js');
      const body = base.slice(base.indexOf('let callDepth = 1;'), base.indexOf('const renderEvidence = (res) => {'));
      const dom = setupMockDom();
      try {
        const region = { id:'text', vmAddr:addr, size:0x4000n };
        const symbols = { functionCount:4, functionAt(site) {
          const start = site & ~0xfffn;
          return { start, end:start + 0x1000n };
        } };
        const index = (edges, complete) => new ProgramIndex({
          callFrom:new BigUint64Array(edges.map(([from]) => from + 4n)),
          callTo:new BigUint64Array(edges.map(([,to]) => to)),
          completeness:{ complete, reasons:complete ? [] : ['other:program-scan-failed'] },
        }, symbols, region);
        const pending = Promise.withResolvers(), modes = [], graphs = [];
        priority.registerProgramMode(pending.promise, autoWasm);
        const app = { symbols, programBusy:pending.promise,
          async localCallGraph(_addr, options) {
            modes.push(options.autoWasm);
            if (local === 'reject') throw new Error('local region unavailable');
            return { program:local && index(local, true) };
          },
        };
        const signal = new AbortController().signal, content = new MockElement();
        const render = runInNewContext(body + '\nrenderCalls', {
          ...priority, app, content, addr, text:(_ja,en) => en, h, card, uiButton, loadingState, listRow, emptyState, callGraph,
          tabRenderScope:{ spawn:() => signal }, viewCurrent:() => true, routeSignal:signal,
          findEntryPaths, ja:() => false, functionName:(_app, a) => String(a),
          safeBigInt:BigInt, addressText:String, callSubtitle:(_app, a) => String(a), disposeGraphWraps() {}, trackGraphWrap:node => node,
          graphViewKey:() => 'calls', graphLegend:() => new MockElement(), recordFallback() {},
          renderGraph:(_nodes, edges) => { graphs.push(edges.map(e => [BigInt(e.from), BigInt(e.to)])); return new MockElement(); },
        });
        await render();
        assert.deepEqual(modes, [autoWasm]);
        assert.doesNotMatch(content.textContent, /From a function nothing calls/);
        pending.resolve(index(published, complete));
        await tick();
        assert.doesNotMatch(content.textContent, /unsupported|Indexing is in progress/i);
        assert.ok(content.textContent.includes(`Callers (${expected.filter(([,to]) => to === addr).length})`), content.textContent);
        assert.ok(content.textContent.includes(`Callees (${expected.filter(([from]) => from === addr).length})`), content.textContent);
        if (complete) {
          assert.doesNotMatch(content.textContent, /incomplete/i);
          assert.match(content.textContent, /From a function nothing calls/);
        } else {
          assert.match(content.textContent, /incomplete/i);
          assert.doesNotMatch(content.textContent, /No callers found|No callees found|No path from a known entry point/);
          assert.doesNotMatch(content.textContent, /From a function nothing calls/);
        }
        assert.doesNotMatch(content.textContent, /×2/, 'overlapping scans must not double the site count');
        assert.deepEqual(graphs.at(-1).toSorted(), expected.toSorted());
        content.querySelectorAll('button').find(button => button.dataset.depth === '2').click();
        const deeper = scenario === 'both directions' ? [...expected, [c, b], [a, c]] : expected;
        assert.deepEqual(graphs.at(-1).toSorted(), deeper.toSorted());
        if (!complete) {
          assert.match(content.textContent, /incomplete/i);
          assert.doesNotMatch(content.textContent, /From a function nothing calls/);
        }
      } finally { dom.restore(); }
    });
  }
}

for (const autoWasm of [false, true]) {
  test(`REG-CALLS-ENTRY: ${autoWasm ? 'automatic' : 'manual'} partial scans preserve proven launches without inventing roots`, async () => {
    const { runInNewContext } = await import('node:vm');
    const { setImmediate:tick } = await import('node:timers/promises');
    const { installDemandDrivenAnalysis } = await import('../../js/analysis/demand-driven-runtime.js');
    const { installSharedAppArtifacts, ensureCurrentProgram } = await import('../../js/analysis/shared-app-artifacts.js');
    const priority = await import('../../js/analysis/interactive-priority.js');
    const { callGraph } = await import('../../js/graphview-base.js');
    const { h, card, uiButton, loadingState, listRow } = await import('../../js/ui/primitives.js');
    const base = read('js/ui/product-base.js');
    const body = base.slice(base.indexOf('let callDepth = 1;'), base.indexOf('const renderEvidence = (res) => {'));
    const dom = setupMockDom();
    try {
      const addr = 0x1000n, caller = 0x2000n, main = 0x3000n;
      const funcs = [addr, caller, main];
      const regions = ['text', 'caller', 'launch'].map((id, i) => ({
        id, section:id, exec:true, vmAddr:funcs[i], size:16n, fileOffset:BigInt(i * 16),
      }));
      const started = Promise.withResolvers(), release = Promise.withResolvers();
      let failed = 'launch';
      const modes = [];
      const app = {
        backend:{ gen:1, binaryId:'entry', async scanProgram(id, _report, options) {
          modes.push(!!options.autoWasm);
          if (options.analysisPriority !== 'interactive') {
            started.resolve();
            await release.promise;
            if (id === failed) throw new Error('region unavailable');
          }
          const { vmAddr } = regions.find(region => region.id === id);
          const to = id === 'launch' ? caller : id === 'caller' ? addr : null;
          return { regionId:id, vmAddr, callCount:to ? 1 : 0,
            callFrom:new BigUint64Array(to ? [vmAddr + 4n] : []), callTo:new BigUint64Array(to ? [to] : []) };
        } },
        store:new Map([['architecture','arm64'], ['regions',regions], ['currentRegion',regions[0]]]),
        programRegions:() => regions, codeRegion:() => regions[0], executableRegionFor:() => regions[0],
        symbols:{ gen:0, functionStartsComplete:true, funcs, functionCount:funcs.length,
          nameAt:a => a === main ? '_main' : null,
          functionAt(site) {
            const start = funcs.find(a => site >= a && site < a + 16n);
            return start == null ? null : { start, end:start + 16n };
          } },
      };
      installDemandDrivenAnalysis(app);
      installSharedAppArtifacts(app);
      const signal = new AbortController().signal, content = new MockElement();
      const render = runInNewContext(body + '\nrenderCalls', {
        ...priority, app, content, addr, text:(_ja,en) => en, ja:() => false, h, card, uiButton, loadingState, listRow,
        callGraph, findEntryPaths, functionName:(_app, a) => app.symbols.nameAt(a) ?? '0x' + a.toString(16),
        tabRenderScope:{ spawn:() => signal }, viewCurrent:() => true, routeSignal:signal,
        safeBigInt:BigInt, addressText:String, callSubtitle:(_app, a) => String(a), disposeGraphWraps() {}, trackGraphWrap:node => node,
        graphViewKey:() => 'calls', graphLegend:() => new MockElement(), renderGraph:() => new MockElement(),
      });
      const publication = ensureCurrentProgram(app, { autoWasm, priority:'background' });
      await started.promise;
      await render();
      assert.match(content.textContent, /Callers \(0\)/);
      release.resolve();
      const partial = await publication;
      await tick();
      assert.ok(partial.graphCompleteness.reasons.includes('launch:program-scan-failed'));
      assert.match(content.textContent, /Callers \(1\)/);
      assert.match(content.textContent, /Partial search/);
      assert.doesNotMatch(content.textContent, /From a function nothing calls|No path from a known entry point|App launch/);
      // The target region contains no call sites. Losing it leaves both incoming edges proven.
      failed = 'text';
      await render();
      assert.ok(app.program.graphCompleteness.reasons.includes('text:program-scan-failed'));
      assert.match(content.textContent, /App launch_main→0x2000→0x1000/);
      assert.match(content.textContent, /Partial search/);
      failed = null;
      await render();
      assert.equal(app.program.graphCompleteness.callsComplete, true);
      assert.match(content.textContent, /App launch_main→0x2000→0x1000/);
      assert.doesNotMatch(content.textContent, /From a function nothing calls|Partial search|incomplete/);
      assert.deepEqual(modes, Array(10).fill(autoWasm));
    } finally { dom.restore(); }
  });
}
