import { describe, it, afterEach } from 'node:test';
import assert from 'node:assert/strict';

import { showPinned, showAccuracyNotes, showFunctionReport } from '../js/panels-base.js';
import { showGlobals, showLinkage, showIl2cpp, showTypes as showArmTypes } from '../js/tools-base.js';
import { showTools, showTypes, showStructRecover, parseDebuggerArgument } from '../js/tools.js';
import { NoteStore } from '../js/names.js';
import { closeAllSheets } from '../js/ui.js';
import { sectionIndexRow, openProductSection, explorerSectionRow } from '../js/ui/product-base.js';
import { setLang } from '../js/i18n.js';
import { showSections } from '../js/ui/panels/file.js';
import { App } from '../js/app.js';

function installMiniDom(lang = 'ja') {
  const prev = {
    document: globalThis.document,
    window: globalThis.window,
    requestAnimationFrame: globalThis.requestAnimationFrame,
    CustomEvent: globalThis.CustomEvent,
    navigator: globalThis.navigator,
  };

  class ClassList {
    constructor() { this.set = new Set(); }
    add(...xs) { for (const x of xs) if (x) this.set.add(x); }
    remove(...xs) { for (const x of xs) this.set.delete(x); }
    contains(x) { return this.set.has(x); }
    toggle(x, force) {
      const next = force === undefined ? !this.set.has(x) : !!force;
      if (next) this.set.add(x); else this.set.delete(x);
      return next;
    }
  }

  class MiniEl {
    constructor(tag) {
      this.tagName = String(tag).toUpperCase();
      this.nodeType = 1;
      this.id = '';
      this.htmlFor = '';
      this.classList = new ClassList();
      this.dataset = {};
      this.style = {};
      this.attributes = new Map();
      this.children = [];
      this.parentNode = null;
      this._text = '';
      this.value = '';
      this.disabled = false;
      this.hidden = false;
      this.tabIndex = 0;
      this._listeners = new Map();
    }
    get className() { return [...this.classList.set].join(' '); }
    set className(v) {
      this.classList = new ClassList();
      for (const part of String(v || '').split(/\s+/).filter(Boolean)) this.classList.add(part);
    }
    get childNodes() { return this.children; }
    get childElementCount() { return this.children.length; }
    get isConnected() {
      let cur = this;
      while (cur) {
        if (cur === doc.documentElement || cur === doc.body) return true;
        cur = cur.parentNode;
      }
      return false;
    }
    get textContent() {
      if (this.children.length === 0) return this._text;
      return this._text + this.children.map((c) => c.textContent).join('');
    }
    set textContent(v) {
      this._text = v == null ? '' : String(v);
      this.children.length = 0;
    }
    setAttribute(k, v) { this.attributes.set(String(k), String(v)); }
    getAttribute(k) { return this.attributes.has(k) ? this.attributes.get(k) : null; }
    removeAttribute(k) { this.attributes.delete(String(k)); }
    append(...nodes) {
      for (const n of nodes) {
        if (!n) continue;
        if (n.parentNode) n.remove();
        n.parentNode = this;
        this.children.push(n);
      }
    }
    prepend(...nodes) {
      const valid = nodes.filter(Boolean);
      for (const n of valid) {
        if (n.parentNode) n.remove();
        n.parentNode = this;
      }
      this.children.unshift(...valid);
    }
    appendChild(n) { this.append(n); return n; }
    replaceChildren(...nodes) {
      for (const c of this.children) c.parentNode = null;
      this.children.length = 0;
      this.append(...nodes);
    }
    replaceWith(node) {
      if (!this.parentNode) return;
      const idx = this.parentNode.children.indexOf(this);
      if (idx < 0) return;
      if (node.parentNode) node.remove();
      node.parentNode = this.parentNode;
      this.parentNode.children[idx] = node;
      this.parentNode = null;
    }
    remove() {
      if (!this.parentNode) return;
      const idx = this.parentNode.children.indexOf(this);
      if (idx >= 0) this.parentNode.children.splice(idx, 1);
      this.parentNode = null;
    }
    addEventListener(type, fn) {
      let arr = this._listeners.get(type);
      if (!arr) { arr = []; this._listeners.set(type, arr); }
      arr.push(fn);
    }
    removeEventListener(type, fn) {
      const arr = this._listeners.get(type);
      if (!arr) return;
      const idx = arr.indexOf(fn);
      if (idx >= 0) arr.splice(idx, 1);
    }
    click() {
      for (const fn of [...(this._listeners.get('click') || [])]) {
        fn({ type: 'click', target: this, currentTarget: this, stopPropagation() {}, preventDefault() {} });
      }
    }
    focus() {}
    select() {}
    scrollIntoView() {}
    closest() { return null; }
    contains(node) {
      let cur = node;
      while (cur) {
        if (cur === this) return true;
        cur = cur.parentNode;
      }
      return false;
    }
    querySelectorAll(sel) {
      const out = [];
      const matches = (el) => {
        if (sel.startsWith('.')) return el.classList.contains(sel.slice(1));
        return el.tagName === sel.toUpperCase();
      };
      const walk = (node) => {
        for (const c of node.children) {
          if (matches(c)) out.push(c);
          walk(c);
        }
      };
      walk(this);
      return out;
    }
    querySelector(sel) { return this.querySelectorAll(sel)[0] || null; }
  }

  const root = new MiniEl('html');
  root.lang = lang;
  const body = new MiniEl('body');
  const overlays = new MiniEl('div');
  overlays.id = 'overlays';
  body.append(overlays);
  root.append(body);

  const doc = {
    documentElement: root,
    body,
    activeElement: null,
    createElement: (tag) => new MiniEl(tag),
    createTextNode: (text) => {
      const n = new MiniEl('#text');
      n.nodeType = 3;
      n._text = String(text ?? '');
      return n;
    },
    getElementById: (id) => (id === 'overlays' ? overlays : null),
    addEventListener() {},
    removeEventListener() {},
    dispatchEvent() { return true; },
  };

  globalThis.document = doc;
  globalThis.window = { innerWidth: 1024, innerHeight: 768, addEventListener() {}, removeEventListener() {} };
  globalThis.requestAnimationFrame = () => 0;
  if (typeof globalThis.CustomEvent !== 'function') {
    globalThis.CustomEvent = class CustomEvent { constructor(type, init) { this.type = type; this.detail = init?.detail; } };
  }
  setLang(lang);

  return {
    overlays,
    restore() {
      closeAllSheets();
      setLang('ja');
      globalThis.document = prev.document;
      globalThis.window = prev.window;
      globalThis.requestAnimationFrame = prev.requestAnimationFrame;
      globalThis.CustomEvent = prev.CustomEvent;
    },
  };
}

let env = null;
afterEach(() => {
  if (env) {
    env.restore();
    env = null;
  }
});

describe('fe-sweep-r4-track-04: Track 4 regression tests', () => {
  it('R4-T4-01: showPinned aborts attachIrFlow on sheet close and ignores stale slice/epoch updates', async () => {
    env = installMiniDom('en');
    let resolveChunk = null;
    let capturedSignal = null;
    const region = { id: 1, name: '__TEXT,__text', vmAddr: 0x100004000n, size: 0x100n, exec: true };
    const app = {
      backend: {
        gen: 1,
        fetchChunk(_rid, _c, _asm, opts) {
          capturedSignal = opts?.signal || null;
          return new Promise((resolve) => { resolveChunk = resolve; });
        },
      },
      store: {
        _slice: 0,
        get(k) {
          if (k === 'canDisassemble') return true;
          if (k === 'architecture') return 'arm64';
          if (k === 'sliceIndex') return this._slice;
          return null;
        },
      },
      symbols: {
        functionCount: 1,
        nameAt: () => '_calcHp',
        functionAt: () => ({ start: 0x100004000n, end: 0x100004010n }),
      },
      executableRegionFor: () => region,
      validatedFunctionRange: () => ({ ok: true, region, start: 0x100004000n, end: 0x100004010n }),
    };
    const pin = {
      goal: { id: 'hp', text: 'HP' },
      verdict: 'confirmed',
      missing: [],
      candidates: [],
      universe: 1,
      top: {
        kind: 'function',
        addr: 0x100004000n,
        fusion: { probability: 0.99 },
        why: [],
      },
    };

    // Case A: slice changes before async analysis finishes -> flow-host must not be overwritten with stale empty/IR state
    showPinned(app, pin);
    const flowHost = env.overlays.querySelector('.flow-host');
    assert.ok(flowHost, 'flow-host should be mounted');
    assert.ok(flowHost.querySelector('.flow-pending'), 'initial pending message should be present');

    await new Promise((r) => setTimeout(r, 5));
    assert.ok(capturedSignal, 'attachIrFlow should receive AbortSignal from showPinned');
    assert.equal(capturedSignal.aborted, false);

    app.store._slice = 1;
    if (resolveChunk) resolveChunk({ mn: ['ret'], ops: [''], bytes: new Uint8Array([0xC0, 0x03, 0x5F, 0xD6]) });
    await new Promise((r) => setTimeout(r, 20));
    assert.equal(flowHost.querySelector('.beginner-empty'), null, 'stale slice completion must not overwrite flow-host');

    closeAllSheets();

    // Case B: closing sheet while attachIrFlow is in-flight aborts its AbortSignal
    capturedSignal = null;
    resolveChunk = null;
    app.backend = {
      gen: 2,
      fetchChunk(_rid, _c, _asm, opts) {
        capturedSignal = opts?.signal || null;
        return new Promise((resolve) => { resolveChunk = resolve; });
      },
    };
    showPinned(app, pin);
    await new Promise((r) => setTimeout(r, 5));
    assert.ok(capturedSignal, 'in-flight attachIrFlow should receive AbortSignal');
    assert.equal(capturedSignal.aborted, false);
    closeAllSheets();
    assert.equal(capturedSignal.aborted, true, 'closing showPinned sheet must abort in-flight attachIrFlow signal');
    assert.equal(env.overlays.querySelectorAll('.sheet').length, 0);
  });

  it('R4-T4-02: tools-base showGlobals does not render "null か所から参照" when program is null and respects i18n', async () => {
    env = installMiniDom('en');
    const dataRegion = { id: 2, name: '__DATA,__data', section: '__data', vmAddr: 0x100010000n, size: 0x100n, exec: false };
    const app = {
      backend: { gen: 1 },
      program: null,
      ensureProgram: () => Promise.reject(new Error('unsupported')),
      store: {
        get(k) {
          if (k === 'regions') return [dataRegion];
          if (k === 'sliceIndex') return 0;
          return null;
        },
      },
      symbols: {
        symbolList: () => [{ addr: 0x100010010n, name: '_g_gold' }],
      },
      goToAddress() {},
    };

    await showGlobals(app);
    const text = env.overlays.textContent;
    assert.ok(!text.includes('null か所から参照'), `must not render null ref count, got: ${text}`);
    assert.ok(text.includes('references unknown'), `English mode should render English fallback, got: ${text}`);
    assert.ok(!/[\u3040-\u30ff\u4e00-\u9faf]/.test(text), `English mode must not leak Japanese text, got: ${text}`);
  });

  it('R4-T4-03: showAccuracyNotes renders ACCURACY_NOTES in English when lang is en', () => {
    env = installMiniDom('en');
    showAccuracyNotes({}, null);
    const text = env.overlays.textContent;
    assert.ok(text.includes('Reading Mach-O sections'), 'should include English feature name');
    assert.ok(text.includes('Disassembling instructions'), 'should include English disassembly entry');
    assert.ok(!/[\u3040-\u30ff\u4e00-\u9faf]/.test(text), `English showAccuracyNotes must not contain Japanese text, got: ${text}`);

    closeAllSheets();
    setLang('ja');
    showAccuracyNotes({}, null);
    const jaText = env.overlays.textContent;
    assert.ok(jaText.includes('Mach-O の区画を読む'), 'Japanese mode should preserve Japanese feature names');
  });

  it('R4-T4-04: stacked showFunctionReport sheets for the same address get unique gemini-question IDs', async () => {
    env = installMiniDom('en');
    const region = { id: 1, name: '__TEXT,__text', vmAddr: 0x100004000n, size: 0x100n, exec: true };
    const app = {
      backend: {
        gen: 1,
        fetchChunk: async () => ({
          mn: ['ret'],
          ops: [''],
          bytes: new Uint8Array([0xC0, 0x03, 0x5F, 0xD6]),
        }),
      },
      store: {
        get(k) {
          if (k === 'architecture') return 'arm64';
          if (k === 'sliceIndex') return 0;
          if (k === 'canDisassemble') return true;
          return null;
        },
      },
      symbols: {
        gen: 1,
        functionCount: 1,
        nameAt: () => '_sameFn',
        functionAt: () => ({ start: 0x100004000n, end: 0x100004004n }),
      },
      viewer: { setBlockOverlay() {} },
      ownerOf: () => null,
      ensureProgram: async () => null,
      executableRegionFor: () => region,
      validatedFunctionRange: () => ({ ok: true, region, start: 0x100004000n, end: 0x100004004n }),
    };

    showFunctionReport(app, 0x100004000n, null);
    await new Promise((r) => setTimeout(r, 20));
    showFunctionReport(app, 0x100004000n, null);
    await new Promise((r) => setTimeout(r, 20));

    const textareas = env.overlays.querySelectorAll('textarea');
    const labels = env.overlays.querySelectorAll('label').filter((l) => l.htmlFor && l.htmlFor.startsWith('gemini-question-'));
    assert.equal(textareas.length, 2, 'both stacked sheets should have a gemini textarea');
    assert.equal(labels.length, 2, 'both stacked sheets should have a gemini label');
    assert.notEqual(textareas[0].id, textareas[1].id, 'textarea IDs must be unique across stacked sheets');
    assert.equal(labels[0].htmlFor, textareas[0].id);
    assert.equal(labels[1].htmlFor, textareas[1].id);
  });

  it('R4-T4-05: js/tools.js showTools, showTypes, showStructRecover, and parseDebuggerArgument localize in English', async () => {
    env = installMiniDom('en');
    const badArg = parseDebuggerArgument('not-a-number');
    assert.equal(badArg.ok, false);
    assert.ok(!/[\u3040-\u30ff\u4e00-\u9faf]/.test(badArg.error), `parseDebuggerArgument error should be English: ${badArg.error}`);

    const app = {
      backend: { gen: 1 },
      store: {
        get(k) {
          if (k === 'architecture') return 'mips';
          if (k === 'currentRegion') return null;
          return null;
        },
      },
      symbols: { functionCount: 0 },
      viewer: { selectedRow: -1 },
      codeRegion: () => null,
      openOverview() {},
      openInvestigate() {},
      openFeatures() {},
    };

    showTools(app);
    const toolsText = env.overlays.textContent;
    assert.ok(toolsText.includes('Analysis Tools'), 'showTools title should be English');
    assert.ok(toolsText.includes('Current function'), 'showTools group header should be English');
    assert.ok(!/[\u3040-\u30ff\u4e00-\u9faf]/.test(toolsText), `English showTools must not contain Japanese text: ${toolsText}`);

    closeAllSheets();
    await showTypes(app, 0x1000n);
    const typesText = env.overlays.textContent;
    assert.ok(typesText.includes('Types & variables'), 'showTypes title should be English');
    assert.ok(!/[\u3040-\u30ff\u4e00-\u9faf]/.test(typesText), `English showTypes must not contain Japanese text: ${typesText}`);

    closeAllSheets();
    await showStructRecover(app, 0x1000n);
    const structText = env.overlays.textContent;
    assert.ok(structText.includes('Recover struct layout'), 'showStructRecover title should be English');
    assert.ok(!/[\u3040-\u30ff\u4e00-\u9faf]/.test(structText), `English showStructRecover must not contain Japanese text: ${structText}`);
  });
});

describe('Selected language in Advanced tool sheets', () => {
  for (const locale of ['en', 'ja']) it(locale + ': Linkage tabs, ARM types, and Unity metadata chooser', async () => {
    env = installMiniDom(locale);
    const en = locale === 'en';
    const app = {
      currentSlice: () => null,
      store: { get: key => key === 'currentRegion' ? 'text' : key === 'architecture' ? 'arm64' : null },
      notes: { typeOf: () => '' },
      analyzeFunctionAt: async () => ({ model: { instructions: [], argRegs: [0] } }),
    };
    const expect = label => {
      const visible = env.overlays.textContent;
      assert.ok(visible.includes(label), visible);
      if (en) assert.doesNotMatch(visible, /[\u3040-\u30ff\u4e00-\u9faf]/);
    };
    await showLinkage(app);
    expect(en ? 'Imports' : '外部API');
    const tabs = env.overlays.querySelectorAll('.chip');
    tabs[1].click(); expect(en ? 'exported symbols' : '外部公開シンボル');
    tabs[2].click(); expect(en ? 'file header' : 'ファイルヘッダ');
    closeAllSheets();
    await showArmTypes(app, 0x1000n);
    expect(en ? 'Stack variables' : 'スタック上の変数');
    closeAllSheets();
    showIl2cpp(app);
    expect(en ? 'Load global-metadata.dat' : 'global-metadata.dat を読み込む');
  });
});

describe('Explorer section sizes', () => {
  it('opens the empty-section explanation once without entering Code; mapped rows still navigate once', () => {
    env = installMiniDom('en');
    const paths = [];
    const router = { navigate(path) { paths.push(path); return true; } };
    const app = { selectRegion: App.prototype.selectRegion };
    for (const zerofill of [true, false]) {
      const region = { id:'empty', name:'__bss', vmAddr:0x2000n, size:0n, declaredSize:128n, zerofill };
      const row = explorerSectionRow(app, router, { region, name:region.name, addr:region.vmAddr, size:region.size });
      row.click();
      assert.equal(env.overlays.querySelectorAll('.dialog').length, 1);
      assert.deepEqual(paths, []);
      env.overlays.querySelector('.dialog').querySelector('button').click();
    }
    const region = { id:'text', name:'__text', vmAddr:0x3000n, size:8n, fileOffset:10n };
    const selected = [];
    explorerSectionRow({ selectRegion:r => selected.push(r) }, router, { region, name:region.name, addr:region.vmAddr, size:region.size }).click();
    assert.deepEqual(selected, [region]); assert.deepEqual(paths, ['/code/12288']);
  });
  it('separates VM and file bytes for zero-fill without changing navigation, truncated or unknown sizes', () => {
    env = installMiniDom('en');
    const item = { name:'__common', addr:0x1000n, size:0n, region:{ zerofill:true, declaredSize:481512n } };
    let clicks = 0;
    const row = sectionIndexRow(item, () => { clicks++; });
    const pair = row.querySelector('.ui-section-size-pair');
    assert.deepEqual(pair.children.map(node => node.textContent), ['File: 0 B', 'VM: 481512 B']);
    row.click(); assert.equal(clicks, 1);
    for (const region of [{ zerofill:false, declaredSize:481512n }, { zerofill:true }]) {
      const other = sectionIndexRow({ ...item, region }, () => {});
      assert.equal(other.querySelector('.ui-section-size-pair'), null);
      assert.equal(other.querySelector('.ui-list-row-meta').textContent, '0 bytes');
    }
    const huge = sectionIndexRow({ ...item, region:{ zerofill:true, declaredSize:9007199254740993n } }, () => {});
    assert.match(huge.querySelector('.ui-section-size-pair').title, /9007199254740993 B/);
  });
});

it('REG-SLICE-PICKER: choosing the checked architecture preserves live analysis', () => {
  env = installMiniDom('en');
  const slices = ['arm64', 'x86_64'].map((name, i) => ({ name, regions:[], offset:BigInt(i * 64), size:64n }));
  const info = { slices, size:128n, raw:{ id:'raw', size:128n } };
  const calls = [];
  const app = {
    store:{ get:key => ({ fileInfo:info, sliceIndex:0 })[key] },
    currentSlice:() => slices[0], selectSlice:index => calls.push(index),
  };
  for (const slice of slices) {
    showSections(app);
    env.overlays.querySelectorAll('li').find(row => row.textContent.startsWith(slice.name)).click();
    closeAllSheets();
  }
  assert.deepEqual(calls, [1]);
});

it('REG-SECTION-DETAIL: Product row opens Code, zero-fill displays VM bytes but cannot jump', () => {
  env = installMiniDom('en');
  const code = { id:'code', name:'__TEXT.__text', section:'__text', vmAddr:0x1000n, fileOffset:0x80n, size:64n, declaredSize:64n, exec:true };
  const bss = { id:'bss', name:'__DATA.__bss', section:'__bss', vmAddr:0x2000n, fileOffset:0n, size:0n, declaredSize:2048n, zerofill:true };
  const unmapped = { id:'strings', name:'.shstrtab', vmAddr:0n, fileOffset:0x100n, size:32n, declaredSize:32n, mapped:false };
  const raw = { id:'raw', vmAddr:0n, fileOffset:0n, size:0x200n, declaredSize:0x200n };
  const slice = { regions:[code, bss, unmapped] };
  const info = { size:raw.size, raw, slices:[slice] };
  const called = [];
  const app = {
    store:{ get: (key) => key === 'fileInfo' ? info : null },
    currentSlice: () => slice,
    selectRegion: (r, opts) => called.push(['select', r.id, opts?.silent ?? null]),
    goToFileOffset: App.prototype.goToFileOffset,
    setMode: (mode, opts) => called.push(['mode', mode, opts.remember]),
    goToAddress: (offset, opts) => {
      called.push(['offset', offset, opts.history]);
      // Model the Product jump's VA route for the same number, which could
      // select mapped data instead of retaining the explicitly selected raw file.
      if (offset === unmapped.fileOffset && opts.history !== false) called.push(['wrong-mapped-section']);
    },
  };
  const router = { navigate: (path) => (called.push(['route', path]), true) };
  const open = () => showSections(app, { openRegion: (r) => openProductSection(app, router, r) });
  const row = (text) => env.overlays.querySelectorAll('li').find((r) => r.textContent.startsWith(text));
  open();
  assert.match(row('__bss').textContent, /File: 0 bytes.+VM: 2\.00 KB/);
  assert.equal(row('__bss').getAttribute('role'), null);
  row('__bss').click();
  assert.deepEqual(called, []);
  row('__text').click();
  assert.deepEqual(called, [['select','code',true],['route','/code/4096']]);
  closeAllSheets(); called.length = 0;
  open();
  assert.match(row('.shstrtab').textContent, /File offset: 0x00000100/i);
  row('.shstrtab').click();
  assert.deepEqual(called, [['route','/code'],['select','raw',true],['mode','hex',false],['offset',0x100n,false]]);
  closeAllSheets(); called.length = 0;
  open();
  row('Whole file').click();
  const wholeFile = [['route','/code'],['select','raw',true],['mode','hex',false],['offset',0n,false]];
  assert.deepEqual(called, wholeFile);
  assert.equal(openProductSection(app, router, { ...unmapped, fileOffset:raw.size }), false);
  assert.equal(openProductSection(app, router, bss), false);
  assert.deepEqual(called, wholeFile);
  called.length = 0;
  app.goToFileOffset(0x84n);
  assert.deepEqual(called, [['select','raw',true],['mode','hex',false],['offset',0x84n,true]],
    'legacy caller still initializes raw mode and records its original history entry');
  closeAllSheets(); called.length = 0;
  showSections(app);
  row('__text').click();
  assert.deepEqual(called, [['select','code',null]], 'legacy caller still selects without Product routing');
});

function installTypeFormDom() {
  const mounted = installMiniDom('en');
  Object.getPrototypeOf(mounted.overlays).getBoundingClientRect = () => ({
    left:0, top:0, bottom:20, right:200, width:200, height:20,
  });
  return mounted;
}

class TypeNoteStorage {
  constructor() { this.map = new Map(); }
  get length() { return this.map.size; }
  key(i) { return [...this.map.keys()][i] ?? null; }
  getItem(k) { return this.map.get(k) ?? null; }
  setItem(k, v) { this.map.set(String(k), String(v)); }
  removeItem(k) { this.map.delete(String(k)); }
}
for (const scope of ['active', 'slice', 'epoch', 'store']) {
  for (const action of ['change','clear']) {
    it(`type form scope ${scope} ${action}`, async () => {
      env = installTypeFormDom();
      const storage = new TypeNoteStorage();
      const options = {storage, enableSync:false};
      const a = new NoteStore('type-a', [], options);
      const b = new NoteStore('type-b', [], options);
      const addr = 0x1234n;
      let slice = 0;
      const app = {
        notes:a, backend:{gen:1}, symbols:{nameAt:()=> 'fixture'},
        store:{get:k=>k==='sliceIndex'?slice:k==='currentRegion'?{}:null},
        analyzeFunctionAt:async()=>({model:{instructions:[],argRegs:[]}}),
      };
      try {
        assert.equal(a.setType(addr,'ret','int32'),true);
        assert.equal(b.setType(addr,'ret','float'),true);
        await showArmTypes(app, addr);
        const rows = env.overlays.querySelectorAll('li');
        const row = rows.find(r=>r.getAttribute('role') === 'button' && r.textContent.startsWith('int32'));
        assert.ok(row, env.overlays.textContent);
        row.click();
        const buttons = env.overlays.querySelector('.menu').querySelectorAll('button');
        const selection = action==='change' ? buttons.find(x=>x.textContent==='uint32') : buttons.find(x=>x.textContent==='Use inferred type');
        assert.ok(selection);
        if (scope==='slice') slice++;
        if (scope==='epoch') app.backend.gen++;
        if (scope==='store') app.notes=b;
        selection.click();
        const expected=scope==='active'?(action==='change'?'uint32':null):'int32';
        assert.equal(a.typeOf(addr,'ret'),expected);
        assert.equal(b.typeOf(addr,'ret'),'float');
        const aReload=new NoteStore('type-a',[],options), bReload=new NoteStore('type-b',[],options);
        try {
          assert.equal(aReload.typeOf(addr,'ret'),expected);
          assert.equal(bReload.typeOf(addr,'ret'),'float');
        } finally { aReload.dispose(); bReload.dispose(); }
      } finally { a.dispose(); b.dispose(); }
    });
  }
}

for (const scope of ['slice','epoch','store']) {
  it(`type form scope stale row ${scope}`, async () => {
    env = installTypeFormDom();
    const a = new NoteStore('type-row-a', [], {memoryOnly:true});
    const b = new NoteStore('type-row-b', [], {memoryOnly:true});
    const addr = 0x1234n;
    let slice = 0;
    const app = {
      notes:a, backend:{gen:1}, symbols:{nameAt:()=> 'fixture'},
      store:{get:k=>k==='sliceIndex'?slice:k==='currentRegion'?{}:null},
      analyzeFunctionAt:async()=>({model:{instructions:[],argRegs:[]}}),
    };
    try {
      a.setType(addr,'ret','int32'); b.setType(addr,'ret','float');
      await showArmTypes(app, addr);
      const row = env.overlays.querySelectorAll('li').find(r=>r.getAttribute('role')==='button' && r.textContent.startsWith('int32'));
      assert.ok(row);
      if(scope==='slice')slice++;else if(scope==='epoch')app.backend.gen++;else app.notes=b;
      row.click();
      assert.equal(env.overlays.querySelector('.menu'),null);
      assert.equal(a.typeOf(addr,'ret'),'int32');
      assert.equal(b.typeOf(addr,'ret'),'float');
    } finally { a.dispose(); b.dispose(); }
  });
}
it('type form scope changed before model returns', async () => {
  env = installTypeFormDom();
  const a = new NoteStore('type-pending-a', [], {memoryOnly:true});
  const b = new NoteStore('type-pending-b', [], {memoryOnly:true});
  let resolveModel;
  const app = { notes:a, backend:{gen:1}, symbols:{nameAt:()=> 'fixture'}, store:{get:k=>k==='currentRegion'?{}:null},
    analyzeFunctionAt:()=>new Promise(resolve=>{resolveModel=resolve;}) };
  try {
    a.setType(0x1234n,'ret','int32'); b.setType(0x1234n,'ret','float');
    const pending=showArmTypes(app,0x1234n);
    app.notes=b;resolveModel({model:{instructions:[],argRegs:[]}});
    await pending;
    assert.equal(env.overlays.querySelectorAll('li').length,0);
    assert.equal(b.typeOf(0x1234n,'ret'),'float');
  } finally { a.dispose(); b.dispose(); }
});
