import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { extractFunctionPrototypes, parseDebugInfo } from '../js/analysis/debug/dwarf.js';
import { mergeMachOAnalysisResults } from '../js/macho-analysis-merge.js';
import { SymbolIndex } from '../js/symbols.js';
import { captureAppAnalysisState, applyAppAnalysisState } from '../js/cache/analysis-resume.js';
import { createAppAnalysisQueryAdapter } from '../js/analysis/query/app-adapter.js';
import { createApi } from '../js/script.js';
import { applyWorkspaceProject } from '../js/workspace.js';
import { createHexProject } from '../js/project/index.js';
import { NoteStore } from '../js/names.js';
import { PatchSet } from '../js/patch.js';
import { showNotes } from '../js/tools-base.js';

function withMockDocument(fn) {
  const prevDocument = globalThis.document;
  const prevCustomEvent = globalThis.CustomEvent;
  const prevRaf = globalThis.requestAnimationFrame;
  const listeners = new Map();

  class MockCustomEvent {
    constructor(type, init = {}) {
      this.type = type;
      this.detail = init.detail;
    }
  }

  class MockElement {
    constructor(tag) {
      this.tagName = String(tag || 'div').toUpperCase();
      this.className = '';
      this.textContent = '';
      this.value = '';
      this.type = '';
      this.disabled = false;
      this.tabIndex = 0;
      this.id = '';
      this.lang = 'en';
      this.parentNode = null;
      this.children = [];
      this.dataset = {};
      this.style = {};
      this.hidden = false;
      this.attrs = new Map();
      this.listeners = new Map();
      this.isConnected = false;
      this.classList = {
        _set: new Set(),
        add: (...cls) => { for (const c of cls) this.classList._set.add(c); },
        remove: (...cls) => { for (const c of cls) this.classList._set.delete(c); },
        toggle: (c, force) => {
          if (force === undefined) {
            if (this.classList._set.has(c)) this.classList._set.delete(c);
            else this.classList._set.add(c);
          } else if (force) this.classList._set.add(c);
          else this.classList._set.delete(c);
        },
        contains: (c) => this.classList._set.has(c),
      };
    }
    get childNodes() { return this.children; }
    _setConnected(flag) {
      this.isConnected = flag;
      for (const ch of this.children) ch._setConnected(flag);
    }
    append(...nodes) {
      for (const n of nodes) {
        if (!n) continue;
        if (typeof n === 'string') {
          this.textContent += n;
          continue;
        }
        if (n.parentNode) n.remove();
        n.parentNode = this;
        n._setConnected(this.isConnected);
        this.children.push(n);
      }
    }
    replaceChildren(...nodes) {
      for (const ch of this.children) {
        ch.parentNode = null;
        ch._setConnected(false);
      }
      this.children = [];
      this.append(...nodes);
    }
    remove() {
      if (!this.parentNode) return;
      const idx = this.parentNode.children.indexOf(this);
      if (idx >= 0) this.parentNode.children.splice(idx, 1);
      this.parentNode = null;
      this._setConnected(false);
    }
    setAttribute(k, v) { this.attrs.set(k, String(v)); }
    removeAttribute(k) { this.attrs.delete(k); }
    getAttribute(k) { return this.attrs.get(k) ?? null; }
    addEventListener(type, cb) {
      if (!this.listeners.has(type)) this.listeners.set(type, new Set());
      this.listeners.get(type).add(cb);
    }
    removeEventListener(type, cb) {
      this.listeners.get(type)?.delete(cb);
    }
    click() {
      const ev = { target: this, stopPropagation() {}, preventDefault() {} };
      for (const cb of [...(this.listeners.get('click') || [])]) cb(ev);
    }
    focus() {}
    select() {}
    querySelectorAll(sel) {
      const results = [];
      const visit = (node) => {
        for (const ch of node.children) {
          if (matchesSimpleSelector(ch, sel)) results.push(ch);
          visit(ch);
        }
      };
      visit(this);
      return results;
    }
    querySelector(sel) { return this.querySelectorAll(sel)[0] || null; }
  }

  function matchesSimpleSelector(el, sel) {
    for (const part of String(sel).split(',').map((s) => s.trim())) {
      if (part.startsWith('.')) {
        const cls = part.slice(1);
        if (el.className.split(/\s+/).includes(cls) || el.classList.contains(cls)) return true;
      } else if (part.toUpperCase() === el.tagName) {
        return true;
      }
    }
    return false;
  }

  const root = new MockElement('div');
  root.id = 'app';
  root.isConnected = true;
  const overlays = new MockElement('div');
  overlays.id = 'overlays';
  root.append(overlays);
  const toasts = new MockElement('div');
  toasts.id = 'toasts';
  root.append(toasts);

  const dispatched = [];
  const mockDoc = {
    documentElement: root,
    body: root,
    activeElement: null,
    createElement: (tag) => new MockElement(tag),
    getElementById: (id) => {
      if (id === 'overlays') return overlays;
      if (id === 'toasts') return toasts;
      if (id === 'app') return root;
      return null;
    },
    querySelector: (sel) => root.querySelector(sel),
    querySelectorAll: (sel) => root.querySelectorAll(sel),
    addEventListener: (type, cb) => {
      if (!listeners.has(type)) listeners.set(type, new Set());
      listeners.get(type).add(cb);
    },
    removeEventListener: (type, cb) => { listeners.get(type)?.delete(cb); },
    dispatchEvent: (event) => {
      dispatched.push(event);
      for (const cb of [...(listeners.get(event.type) || [])]) cb(event);
      return true;
    },
  };

  globalThis.document = mockDoc;
  if (typeof globalThis.CustomEvent !== 'function') globalThis.CustomEvent = MockCustomEvent;
  globalThis.requestAnimationFrame = () => 0;

  const restore = () => {
    if (prevDocument === undefined) delete globalThis.document;
    else globalThis.document = prevDocument;
    if (prevCustomEvent === undefined) delete globalThis.CustomEvent;
    else globalThis.CustomEvent = prevCustomEvent;
    if (prevRaf === undefined) delete globalThis.requestAnimationFrame;
    else globalThis.requestAnimationFrame = prevRaf;
  };

  try {
    const out = fn({ document: mockDoc, overlays, dispatched });
    if (out && typeof out.then === 'function') {
      return out.finally(restore);
    }
    restore();
    return out;
  } catch (err) {
    restore();
    throw err;
  }
}

test('1. mergeMachOAnalysisResults preserves and merges funcPrototypes from legacy and normalized', () => {
  const legacy = {
    addrs: new BigUint64Array([0x1000n, 0x1010n]),
    kinds: new Uint8Array([1, 1]),
    flags: new Uint8Array([0, 0]),
    names: ['_legacy_only', '_shared'],
    funcs: new BigUint64Array([0x1000n, 0x1010n]),
    funcPrototypes: {
      '4096': { returnType: 'int', params: [{ name: 'a', type: 'int' }] },
      '4112': { returnType: 'void', params: [] },
    },
  };
  const normalized = {
    addrs: new BigUint64Array([0x1010n, 0x1020n]),
    kinds: new Uint8Array([2, 2]),
    flags: new Uint8Array([1, 1]),
    names: ['_shared', '_norm_only'],
    symbolTruth: { source: 'BinaryImage', normalized: true, complete: true, reasons: [] },
    funcPrototypes: {
      '4112': { returnType: 'long', params: [{ name: 'x', type: 'long' }] },
      '4128': { returnType: 'const char *', params: [] },
    },
  };

  const merged = mergeMachOAnalysisResults(legacy, normalized);
  assert.deepEqual(merged.funcPrototypes['4096'], legacy.funcPrototypes['4096']);
  assert.deepEqual(merged.funcPrototypes['4112'], normalized.funcPrototypes['4112']);
  assert.deepEqual(merged.funcPrototypes['4128'], normalized.funcPrototypes['4128']);
});

test('2. worker.js prefetchDwarfSections adds selected.fileOffset baseOffset for FAT Mach-O slices', () => {
  const workerSrc = fs.readFileSync(new URL('../js/platform/worker.js', import.meta.url), 'utf8');
  const start = workerSrc.indexOf('async function prefetchDwarfSections(selected, signal)');
  assert.ok(start >= 0, 'prefetchDwarfSections must exist');
  const body = workerSrc.slice(start, start + 1800);
  assert.match(body, /const\s+baseOffset\s*=\s*BigInt\(selected\?\.fileOffset\s*\?\?\s*0\);/);
  assert.match(body, /readFileRange\(baseOffset\s*\+\s*BigInt\(sec\.fileOffset\),\s*size,\s*signal\)/);

  // Verify offset arithmetic directly for FAT slice #2 (fileOffset = 0x4000) + section fileOffset = 0x200
  const selected = { fileOffset: 0x4000n };
  const sec = { fileOffset: 0x200 };
  const baseOffset = BigInt(selected?.fileOffset ?? 0);
  assert.equal(baseOffset + BigInt(sec.fileOffset), 0x4200n);
});

test('3. captureSymbols serializes funcPrototypes and applyAppAnalysisState restores them', () => {
  const proto = { returnType: 'int', params: [{ name: 'count', type: 'size_t' }] };
  const symbols = new SymbolIndex({
    addrs: new BigUint64Array([0x2000n]),
    kinds: new Uint8Array([1]),
    flags: new Uint8Array([0]),
    names: ['_compute'],
    funcs: new BigUint64Array([0x2000n]),
    funcPrototypes: { '8192': proto },
  });
  assert.ok(symbols.funcPrototypes instanceof Map);
  assert.deepEqual(symbols.functionPrototypeAt(0x2000n), proto);

  const sourceApp = {
    symbols,
    store: { get: (k) => (k === 'regions' ? [] : null) },
  };
  const snapshot = captureAppAnalysisState(sourceApp, ['symbols']);
  assert.ok(snapshot.symbols);
  assert.equal(snapshot.symbols.funcPrototypes instanceof Map, false);
  assert.deepEqual(snapshot.symbols.funcPrototypes, { '8192': proto });

  const targetApp = {
    symbols: null,
    viewer: { setSymbols() {} },
    store: { set() {} },
  };
  const restored = applyAppAnalysisState(targetApp, snapshot);
  assert.equal(restored, true);
  assert.deepEqual(targetApp.symbols.functionPrototypeAt(0x2000n), proto);
});

test('4. app-adapter.js passes functionPrototype to analyzeSemanticFunction and reads slice.info.relocations', async () => {
  const proto = { returnType: 'uint64_t', params: [{ name: 'ptr', type: 'void *' }] };
  const symbols = new SymbolIndex({
    addrs: new BigUint64Array([0x1000n]),
    kinds: new Uint8Array([1]),
    flags: new Uint8Array([0]),
    names: ['target_fn'],
    funcs: new BigUint64Array([0x1000n]),
    funcEnds: new BigUint64Array([0x1020n]),
    funcPrototypes: { '4096': proto },
  });

  let capturedSemanticInput = null;
  const regions = [{ id: 'text', name: '__text', vmAddr: 0x1000n, size: 0x100n, exec: true }];
  const app = {
    symbols,
    store: {
      get: (k) => {
        if (k === 'architecture') return 'x86_64';
        if (k === 'regions') return regions;
        if (k === 'sliceIndex') return 0;
        if (k === 'fileInfo') {
          return {
            format: 'elf',
            slices: [{
              index: 0,
              regions,
              info: {
                architecture: 'x86_64',
                platform: 'unix',
                relocations: [{ address: 0x1008n, target: 0x2000n, symbol: 'ext_sym' }],
              },
            }],
          };
        }
        return null;
      },
    },
    backend: {
      formatId: 'elf',
      analyzeSemanticFunction: async (input) => {
        capturedSemanticInput = input;
        return {
          address: input.address,
          length: input.length,
          architecture: input.architecture,
          completeness: 'complete',
          instructions: [],
          blocks: [],
        };
      },
    },
  };

  const adapter = createAppAnalysisQueryAdapter(app);
  const res = await adapter.functionById(null, 0x1000n);
  assert.equal(res.status.completeness, 'complete');
  assert.ok(capturedSemanticInput, 'analyzeSemanticFunction should have been called');
  assert.deepEqual(capturedSemanticInput.functionPrototype, proto);

  // Verify explicitRelocations wiring in app-adapter.js includes slice?.info?.relocations
  const adapterSrc = fs.readFileSync(new URL('../js/analysis/query/app-adapter.js', import.meta.url), 'utf8');
  assert.match(
    adapterSrc,
    /const\s+explicitRelocations\s*=\s*options\.relocations\s*\?\?\s*model\?\.relocations\s*\?\?\s*slice\?\.relocations\s*\?\?\s*slice\?\.info\?\.relocations\b/,
  );
});

test('5. script.js hex.rename dispatches hex:symbol-renamed with detail.addr', () => withMockDocument(({ dispatched }) => {
  const symbols = new SymbolIndex({
    addrs: new BigUint64Array([0x1000n]),
    kinds: new Uint8Array([1]),
    flags: new Uint8Array([0]),
    names: ['sub_1000'],
    funcs: new BigUint64Array([0x1000n]),
  });
  let setNameResult = true;
  const app = {
    symbols,
    notes: {
      setName: () => setNameResult,
    },
    viewer: { setSymbols() {} },
    store: { get: () => null },
  };
  const { api } = createApi(app, { log() {} });

  assert.equal(api.rename(0x1000n, 'renamed_fn'), true);
  assert.equal(dispatched.length, 1);
  assert.equal(dispatched[0].type, 'hex:symbol-renamed');
  assert.equal(dispatched[0].detail.addr, 0x1000n);

  setNameResult = false;
  assert.equal(api.rename(0x1000n, 'blocked_fn'), false);
  assert.equal(dispatched.length, 1);
}));

test('6. workspace.js applyWorkspaceProject dispatches bulk hex:symbol-renamed only on commit', () => withMockDocument(({ dispatched }) => {
  const notes = new NoteStore('test-bin-1');
  notes.save = () => true;
  const symbols = new SymbolIndex({
    addrs: new BigUint64Array([0x1000n]),
    kinds: new Uint8Array([1]),
    flags: new Uint8Array([0]),
    names: ['sub_1000'],
    funcs: new BigUint64Array([0x1000n]),
  });
  const app = {
    notes,
    symbols,
    patches: new PatchSet(),
    viewer: { setSymbols() {} },
    store: { get: () => null, set() {} },
  };
  const project = createHexProject({
    binary: { hash: 'abc123', metadata: {} },
    userNames: [{ address: 0x1000n, value: 'imported_fn' }],
  });

  assert.equal(applyWorkspaceProject(app, project), true);
  assert.equal(dispatched.length, 1);
  assert.equal(dispatched[0].type, 'hex:symbol-renamed');
  assert.deepEqual(dispatched[0].detail, { bulk: true });

  // Failed save rolls back and must not dispatch hex:symbol-renamed
  notes.save = () => false;
  assert.throws(() => applyWorkspaceProject(app, project));
  assert.equal(dispatched.length, 1);
}));

test('7. tools-base.js showNotes subscribes to notes, unsubscribes on close, and dispatches hex:symbol-renamed on import & clear', () => withMockDocument(async ({ overlays, dispatched }) => {
  const notes = new NoteStore('test-bin-notes');
  notes.save = () => true;
  notes.setName(0x1000n, 'initial_fn');

  const symbols = new SymbolIndex({
    addrs: new BigUint64Array([0x1000n]),
    kinds: new Uint8Array([1]),
    flags: new Uint8Array([0]),
    names: ['sub_1000'],
    funcs: new BigUint64Array([0x1000n]),
  });

  let subscribeCalls = 0;
  let unsubscribeCalls = 0;
  const origSubscribe = notes.subscribe.bind(notes);
  notes.subscribe = (fn) => {
    subscribeCalls++;
    const unsub = origSubscribe(fn);
    return () => {
      unsubscribeCalls++;
      unsub();
    };
  };

  const app = {
    notes,
    symbols,
    viewer: { setSymbols() {} },
    store: { get: () => null },
    updateChrome() {},
    goToAddress() {},
    clearUndoHistory() {},
  };

  showNotes(app);
  assert.equal(subscribeCalls, 1, 'showNotes must subscribe to app.notes');
  assert.equal(unsubscribeCalls, 0);

  // Trigger remote-sync / note change and verify sheet re-renders with the new name
  notes.setName(0x1020n, 'remote_synced_fn');
  const sheetText = (node) => [node.textContent, ...node.children.map(sheetText)].join('\n');
  assert.ok(sheetText(overlays).includes('remote_synced_fn'), 'showNotes must re-render on notes change');

  const findButton = (root, ...labels) => root.querySelectorAll('button').find((b) => labels.includes(b.textContent));

  // Test Clear all button -> confirm Clear -> dispatches bulk hex:symbol-renamed
  const clearChip = findButton(overlays, 'Clear all', 'すべて削除');
  assert.ok(clearChip, 'Clear all button should exist');
  clearChip.click();
  const confirmClear = findButton(overlays, 'Clear', '削除');
  assert.ok(confirmClear, 'Clear confirm button should exist');
  confirmClear.click();

  const afterClearEvents = dispatched.filter((e) => e.type === 'hex:symbol-renamed');
  assert.equal(afterClearEvents.length, 1, 'Clear all must dispatch hex:symbol-renamed');
  assert.deepEqual(afterClearEvents[0].detail, { bulk: true });

  // Close the showNotes sheet via Done button and wait for sheet parkTimer to destroy
  const doneBtn = overlays.querySelector('.sheet-done');
  assert.ok(doneBtn, 'Sheet Done button should exist');
  doneBtn.click();
  await new Promise((r) => setTimeout(r, 20));
  assert.equal(unsubscribeCalls, 1, 'showNotes must unsubscribe on sheet close');

  // Re-open showNotes and test JSON import -> dispatches bulk hex:symbol-renamed
  showNotes(app);
  assert.equal(subscribeCalls, 2);
  const importChip = findButton(overlays, 'Import', '読み込む');
  assert.ok(importChip, 'Import button should exist');
  importChip.click();

  const ta = overlays.querySelector('textarea');
  assert.ok(ta, 'Import textarea should exist');
  ta.value = JSON.stringify({ names: { '4096': 'json_imported_fn' }, comments: {} });
  const importSubmit = findButton(overlays, 'Import', '取り込む');
  assert.ok(importSubmit, 'Import submit button should exist');
  importSubmit.click();
  await new Promise((r) => setTimeout(r, 20));

  const importEvents = dispatched.filter((e) => e.type === 'hex:symbol-renamed');
  assert.equal(importEvents.length, 2, 'JSON import must dispatch hex:symbol-renamed');
  assert.deepEqual(importEvents[1].detail, { bulk: true });
  assert.equal(unsubscribeCalls, 1, 'showNotes stays open and subscribed when child import sheet closes');
  const doneBtn2 = overlays.querySelector('.sheet-done');
  assert.ok(doneBtn2, 'Parent Notes sheet Done button should remain open after import');
  doneBtn2.click();
  await new Promise((r) => setTimeout(r, 20));
  assert.equal(unsubscribeCalls, 2, 'showNotes must unsubscribe when parent sheet closes');
}));

// REG-DWARF-ARM64-RET-X0: the metadata must prove a complete direct C
// formal parameter (DW_OP_reg0 for the whole function), not a late/partial
// location or a coincidentally compatible type spelling.
test('RET X30 DWARF witness rejects unbound and inexact parameter evidence', () => {
  const unit = { start: 0, version: 4, addressSize: 8 };
  const attr = (value, form) => ({ value, form });
  const localType = attr(40, 0x13); // ref4
  const root = {
    offset: 1, tag: 0x11, unit, complete: true,
    attributes: new Map([[0x13, attr(0x1d, 0x05)]]), // C11
  };
  const make = ({ form = 0x18, location = Uint8Array.of(0x50), bytes = 4,
                  prototyped = true, convention = null, complete = true, childrenComplete = true } = {}) => {
    const fn = {
      offset: 10, tag: 0x2e, unit, complete: true, childrenComplete, children: [20], parent: 1,
      attributes: new Map([
        [0x03, attr('pass', 0x08)], [0x11, attr(0x4000n, 0x01)],
        [0x12, attr(bytes, 0x06)], [0x49, localType], [0x27, attr(prototyped, 0x0c)],
      ]),
    };
    if (convention != null) fn.attributes.set(0x36, attr(convention, 0x0b));
    const arg = {
      offset: 20, tag: 0x05, unit, complete, parent: 10,
      attributes: new Map([[0x03, attr('x', 0x08)], [0x49, localType], [0x02, attr(location, form)]]),
    };
    const base = {
      offset: 40, tag: 0x24, unit, complete: true,
      attributes: new Map([[0x03, attr('short', 0x08)], [0x0b, attr(2, 0x0b)], [0x3e, attr(5, 0x0b)]]),
    };
    const dies = new Map([root, fn, arg, base].map(node => [node.offset, node]));
    return extractFunctionPrototypes({ dies })['16384']?.dwarfRetX0;
  };
  assert.deepEqual(make(), { address: '16384', type: 'short', paramName: 'x' });
  for (const option of [
    { location: Uint8Array.of(0x51) },             // X1
    { location: Uint8Array.of(0x50, 0x93, 2) },   // register piece
    { form: 0x22, location: 0 },                  // location-list index, not an entry binding
    { form: 0x17, location: 0 },                  // section offset
    { bytes: 8 }, { childrenComplete: false }, { prototyped: false }, { convention: 3 }, { complete: false },
  ]) assert.equal(make(option), undefined, JSON.stringify(option));
});

// REG-RET-X0-LOCALS: optimized locals are not extra ABI parameters.
// The concrete definition alone must bind the full four-byte RET and X0.
test('RET X30 DWARF witness distinguishes locals and paired origin types from extra parameters', () => {
  const unit = { start: 0, version: 5, addressSize: 8 };
  const attr = (value, form = 0x13) => ({ value, form });
  const node = (offset, tag, parent, children, attrs = []) => ({
    offset, tag, parent, unit, children, complete: true, childrenComplete: true, attributes: new Map(attrs),
  });
  const make = (useOrigin, change = () => {}) => {
    const sig = [[3, attr('pass', 8)], [0x27, attr(true, 0x0c)], [0x49, attr(40)]];
    const param = [[3, attr('x', 8)], [0x49, attr(40)]];
    const fn = node(10, 0x2e, 1, [20, 30], [[0x11, attr(4096n, 1)], [0x12, attr(4, 6)],
      ...(useOrigin ? [[0x31, attr(50)]] : sig)]);
    const arg = node(20, 5, 10, [], [[2, attr(Uint8Array.of(0x50), 0x18)],
      ...(useOrigin ? [[0x31, attr(60)]] : param)]);
    const local = node(30, 0x34, 10, []);
    const origin = node(50, 0x2e, 1, [60, 70], [...sig, [0x20, attr(1, 0x0b)]]);
    const formal = node(60, 5, 50, [], param);
    const block = node(70, 0x0b, 50, [80]);
    const nested = node(80, 0x34, 70, []);
    const dies = new Map([
      node(1, 0x11, null, [10, 40, 50], [[0x13, attr(0x1d, 5)]]), fn, arg, local,
      node(40, 0x24, 1, [], [[3, attr('int', 8)], [0x0b, attr(4, 0x0b)], [0x3e, attr(5, 0x0b)]]),
      origin, formal, block, nested,
    ].map((die) => [die.offset, die]));
    change({ fn, arg, local, origin, formal, nested });
    return extractFunctionPrototypes({ dies })['4096']?.dwarfRetX0;
  };
  for (const inherited of [false, true]) {
    assert.deepEqual(make(inherited), { address: '4096', type: 'int', paramName: 'x' });
    for (const edit of [
      ({ local }) => { local.tag = 0x18; }, // unspecified_parameters
      ({ local }) => { local.tag = 5; },
      ({ local }) => { local.complete = false; },
      ({ local }) => { local.parent = 50; },
      ({ arg }) => { arg.attributes.set(2, attr(Uint8Array.of(0x51), 0x18)); },
    ]) assert.equal(make(inherited, edit), undefined);
  }
  for (const edit of [
    ({ origin }) => { origin.unit = { ...unit }; },
    ({ origin }) => { origin.attributes.set(0x36, attr(3, 0x0b)); },
    ({ origin }) => { origin.attributes.set(0x31, attr(50)); },
    ({ formal }) => { formal.parent = 10; },
    ({ nested }) => { nested.tag = 0x18; },
    ({ fn }) => { fn.attributes.set(0x49, attr(40)); },
    ({ arg }) => { arg.attributes.set(0x31, attr(60, 0x10)); }, // nonlocal
    ({ arg, formal }) => {
      formal.attributes.set(2, arg.attributes.get(2));
      arg.attributes.delete(2);
    },
  ]) assert.equal(make(true, edit), undefined);
});

// REG-RET-X0-CU-RANGES: verify containment separately from the provider's
// completeness claim. #5731 still withholds every range-only DIE.
test('RET X30 requires the entire PC extent to lie inside one verified CU interval', () => {
  const u32 = n => [n & 255, n >>> 8 & 255, n >>> 16 & 255, n >>> 24];
  const addr = n => [...u32(n), ...u32(0)];
  const section = bytes => Uint8Array.from([...u32(bytes.length), ...bytes]);
  const debug_abbrev = Uint8Array.of(
    1, 0x11, 1, 0x13, 0x0b, 0x55, 0x17, 0x11, 1, 0, 0, // C CU, ranges/sec_offset, low_pc
    2, 0x24, 0, 3, 8, 0x0b, 0x0b, 0x3e, 0x0b, 0, 0, // int
    3, 0x2e, 1, 3, 8, 0x27, 0x19, 0x49, 0x13, 0x11, 1, 0x12, 0x0b, 0, 0, // function
    4, 5, 0, 3, 8, 0x49, 0x13, 2, 0x18, 0, 0, 0, // argument in X0
  );
  const run = ({ pc = 4096, size = 4, offset = 25, end = [0], addressSize = 8,
    headerVersion = 5, signal, budget } = {}) => {
    const debug_info = section([
      5, 0, 1, 8, ...u32(0), 1, 0x1d, ...u32(offset), ...addr(0),
      2, 105, 110, 116, 0, 4, 5,
      3, 102, 0, ...u32(26), ...addr(pc), 4,
      4, 120, 0, ...u32(26), 1, 0x50, 0, 0,
    ]);
    const debug_rnglists = section([
      headerVersion, 0, addressSize, 0, ...u32(0),
      5, ...addr(2048), 4, 0, 4, 0, // another valid range list
      7, ...addr(4096), size, ...end,
    ]);
    const parsed = parseDebugInfo({ debug_info, debug_abbrev, debug_rnglists }, budget, { signal });
    assert.equal(parsed.complete, false);
    if (parsed.dies.has(12)) assert.equal(parsed.dies.get(12).complete, false);
    return extractFunctionPrototypes(parsed)[pc]?.dwarfRetX0;
  };
  assert.equal(run()?.paramName, 'x');
  for (const options of [
    { size: 3 }, { pc: 4100 }, { offset: 26 }, { offset: 12 }, { offset: 13 },
    { end: [] }, { end: [1, 0] }, { end: [7, ...addr(4096), 4, 0] },
    { addressSize: 4 }, { headerVersion: 4 }, { signal: AbortSignal.abort() },
    { budget: { maxBytesScanned: 8 } },
  ]) assert.equal(run(options), undefined);
});

// Generated from ordinary C, clang-19 --target=aarch64-linux-gnu -std=c11
// -ffreestanding -O2 -g -fno-asynchronous-unwind-tables -fdebug-prefix-map=<dir>=.,
// then ld.lld-19 -e blank. Source, no hand-authored debug annotations:
// short proven_short(short x) { return x; }
// signed char proven_schar(signed char x) { return x; }
// unsigned char proven_uchar(unsigned char x) { return x; }
// int proven_int(int x) { return x; }
// short mismatch(int x) { return x; }
// short multiple(short x, short y) { (void)y; return x; }
// float fp(float x) { return x; }
// short changed(short x) { return x+1; }
// void blank(void) {}
test('RET X30 DWARF witness restores raw native C in the product query only when proved', async () => {
  const { createMcpServer } = await import('../scripts/hex-ida-mcp.mjs');
  const fs = await import('node:fs');
  const os = await import('node:os');
  const path = await import('node:path');
  const { gunzipSync } = await import('node:zlib');
  const { createHash } = await import('node:crypto');
  const bytes = gunzipSync(Buffer.from(
    'H4sIAAAAAAACA61WzWskVRCv11+Zj3xNsku+dpPOOsNGdzNmcGXjrq45RHGTwM6CouAhzEfPpMlMT5zuxKysLAjCIgqCCB6EFUT0L9CTIHjyoN48CIIX73rysIe1+r16PdNv0hkFi9Srql9Vzat+Xa/S917YeVFjDCRp8A2E1iZb5vYG4a+loxDE1sHAdQLGwELb6IvbADsmfydcyhRJRnk9smPSppLsqDQWrWbMvxyTKxS9AvG8238EdQv+O32n7/6SxPgAOanP87pS0XMZ52xWNuy88TkrPwCWY4XCtKkXujOTMwuF3MKU5c+8z2bwvIsstDZm35rTC9ey17MX525OPz8HoJugzQro5jT+HpoXeqZZBDUtTLLyoBduZLNZrOA8CytiKXEG50njr3iFXsQot8JyWUcHNooZOivnhAYaEx7ceVJ6uAaaJjwjoJ+RHq6BpgtPGoxZ6eEaaIbwZMGM9jGFxxSeUbAiD2m3p4QGmiVixmDkXOjRPtzICRW0kRR3TUAqDMV3IhQwUyJnEtKWYWqWZTErlWJWxjSscaymTK20hfwV8jjyZHhwyFeR28gfIT9G51ZCvoP8HnJ4wO8gfxZeFeSnke8jH3Q7R46363oBNA6gKG1/r9MNQKyHnu82Padu1/YqXQgjj6MwDlVbFW8fNp2qW/HsGhpN+8jp+m7Hs0vPFEvFq/bKU5eqpceh/3fart+uBLU9aLQ6lQDrbB+2Aveg5cjfPuRhuHhNpw5dJ1itul7d9ZrFGuxQ88pLlJeXieRlkmskr5BcJ/ksSTk0YMf19p3uNZseYmdnk0r/N4/F6QzyIyQjvFN3F0eXoIf333dDwfMJ+EoCfjkBX0vAryTg6wm4PJqUgm8q8cf0CsLGY4w9HB8LBRPzC5UlPsZ0tqRNmItMC435L9q/7X16/YfF70vGtz/9+LcB5lIG0po8GmZeymybTyLPZbZxXUU+i3wBed7aMqetzDZeZMaKSjucRmK+/fVIxSfIKzeXNEUjR6WzfNUH8NnYqfRoga/mAL7IV4tf4n4SVYwMxOdjb6NHF/maHsCf4GtmAF/la3YAX+PPzAb68znC1f7cIlztz1cJV/uzSrjan/uEq/0ZEK7255uEq/15j3C1P6EYOMcBFOtO9bC52+rUWq4f+NKuVKtd50hartfoSN0PurudRsN3esEIRXn1Ouq1TrvteNGPN7qVthPt5HoxXWT7d9pBpYpyD02hCal0cv4Y8vXT/mLzOTaFY2Ozb6xHgzYasDjo5VgVo/v/ILr5YIH6naN+38CJN2Yk+vKJ00us/96A8pXUo5mE/Abr9dVp+YWE/F8JXGan55cS8h/SKHl5yP6bhK0p+C0aOV8n5Et5K2F/kw66PGT/1xP2f4XybwzZv56w/yeU/6eCqxPtjYT8+zRC7w6p/+2E+g1qyMkh9X9w4tTH+S7zyRl+dI311T9L8uMT/ztg31Pgl0Pqf5CQ/zPlvzsk/x//hJV1GA0AAA==', 'base64'), { maxOutputLength: 3352 });
  assert.equal(createHash('sha256').update(bytes).digest('hex'), 'ce8414f2c8cd4eb2c797a24c1a82e02ed99d39ab2d7925d72234338c471ae184');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'hex-ret-x0-dwarf-'));
  const mcp = createMcpServer({ rootDir: dir });
  let id = 0;
  const call = async (name, args) => {
    const result = await mcp.handleJsonRpc({
      jsonrpc: '2.0', method: 'tools/call', id: ++id, params: { name, arguments: args },
    });
    assert.equal(Boolean(result.result?.isError), false, result.result?.content?.[0]?.text);
    return JSON.parse(result.result.content[0].text);
  };
  try {
    fs.writeFileSync(path.join(dir, 'typed'), bytes);
    const untyped = Buffer.from(bytes);
    const marker = untyped.indexOf(Buffer.from('.debug_info\0'));
    assert.ok(marker > 0);
    untyped[marker] = 'x'.charCodeAt(0); // do not expose that debug section
    fs.writeFileSync(path.join(dir, 'untyped'), untyped);
    await call('open_binary', { path: 'typed' });
    for (const name of ['proven_short', 'proven_schar', 'proven_uchar', 'proven_int']) {
      const result = await call('decompile_function', { path: 'typed', name, style: 'raw' });
      assert.match(result.code, /\breturn x;/, result.code);
    }
    const narrow = await call('decompile_function', { path: 'typed', name: 'mismatch', style: 'ida' });
    assert.match(narrow.code, /short mismatch[(]int x[)][^}]*return x;/, narrow.code);
    for (const name of ['mismatch', 'multiple', 'fp', 'changed', 'blank']) {
      const result = await call('decompile_function', { path: 'typed', name, style: 'raw' });
      assert.doesNotMatch(result.code, /\breturn x;/, result.code);
    }
    const proven = await call('decompile_function', { path: 'typed', name: 'proven_short', style: 'raw' });
    assert.match(proven.code, /short proven_short\((?:short|int16_t) x\)/, proven.code);
    await call('open_binary', { path: 'untyped' });
    const stripped = await call('decompile_function', { path: 'untyped', name: 'proven_short', style: 'raw' });
    assert.doesNotMatch(stripped.code, /\breturn x;/, stripped.code);
  } finally {
    await mcp.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
