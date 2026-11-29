import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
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
  const clearChip = findButton(overlays, 'Clear all', '全部消す');
  assert.ok(clearChip, 'Clear all button should exist');
  clearChip.click();
  const confirmClear = findButton(overlays, 'Clear', '消す');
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
