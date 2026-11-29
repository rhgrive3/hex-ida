import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';

import { libraryInfoAt, libraryIndexFor } from '../js/analysis/library-code.js';
import { collectReport, reportMarkdown } from '../js/ui/investigation-report.js';
import { classItems, buildMissionSection } from '../js/ui/product-base.js';
import { showClassTree } from '../js/ui/panels/class-tree.js';

const productBaseSrc = fs.readFileSync(new URL('../js/ui/product-base.js', import.meta.url), 'utf8');
const searchSrc = fs.readFileSync(new URL('../js/ui/panels/search.js', import.meta.url), 'utf8');
const appCssSrc = fs.readFileSync(new URL('../css/app.css', import.meta.url), 'utf8');
const mobileCssSrc = fs.readFileSync(new URL('../css/mobile.css', import.meta.url), 'utf8');

function createMiniDom() {
  const docListeners = new Map();
  const winListeners = new Map();

  class MiniElement {
    constructor(tagName) {
      this.tagName = String(tagName || 'div').toUpperCase();
      this.className = '';
      this.children = [];
      this.parentNode = null;
      this.style = {};
      this.dataset = {};
      this.attributes = new Map();
      this.listeners = new Map();
      this.hidden = false;
      this.disabled = false;
      this.value = '';
      this._textContent = '';
      this.isConnected = false;
    }

    get childNodes() { return this.children; }

    get classList() {
      const self = this;
      const list = () => new Set(String(self.className || '').split(/\s+/).filter(Boolean));
      const write = (set) => { self.className = [...set].join(' '); };
      return {
        add(...cls) { const s = list(); cls.forEach((c) => c && s.add(c)); write(s); },
        remove(...cls) { const s = list(); cls.forEach((c) => s.delete(c)); write(s); },
        toggle(c, force) {
          const s = list();
          const has = s.has(c);
          const next = force === undefined ? !has : Boolean(force);
          if (next) s.add(c); else s.delete(c);
          write(s);
          return next;
        },
        contains(c) { return list().has(c); },
      };
    }

    get textContent() {
      if (this.children.length === 0) return this._textContent;
      return this._textContent + this.children.map((c) => (typeof c === 'string' ? c : c.textContent)).join('');
    }

    set textContent(val) {
      this.children = [];
      this._textContent = String(val ?? '');
    }

    _propagateConnected(val) {
      this.isConnected = val;
      for (const ch of this.children) {
        if (ch && typeof ch === 'object') ch._propagateConnected(val);
      }
    }

    append(...nodes) {
      for (const n of nodes) {
        if (n == null) continue;
        if (typeof n === 'string') {
          this._textContent += n;
        } else {
          n.parentNode = this;
          n._propagateConnected(this.isConnected);
          this.children.push(n);
        }
      }
    }

    replaceChildren(...nodes) {
      for (const ch of this.children) {
        if (ch && typeof ch === 'object') {
          ch.parentNode = null;
          ch._propagateConnected(false);
        }
      }
      this.children = [];
      this._textContent = '';
      this.append(...nodes);
    }

    remove() {
      if (this.parentNode) {
        const idx = this.parentNode.children.indexOf(this);
        if (idx >= 0) this.parentNode.children.splice(idx, 1);
        this.parentNode = null;
      }
      this._propagateConnected(false);
    }

    setAttribute(k, v) { this.attributes.set(k, String(v)); }
    getAttribute(k) { return this.attributes.has(k) ? this.attributes.get(k) : null; }
    removeAttribute(k) { this.attributes.delete(k); }

    addEventListener(type, fn) {
      if (!this.listeners.has(type)) this.listeners.set(type, new Set());
      this.listeners.get(type).add(fn);
    }

    removeEventListener(type, fn) {
      this.listeners.get(type)?.delete(fn);
    }

    dispatchEvent(ev) {
      const event = ev || { type: '' };
      event.target = event.target || this;
      event.currentTarget = this;
      for (const fn of [...(this.listeners.get(event.type) || [])]) fn(event);
      return true;
    }

    click() {
      this.dispatchEvent({ type: 'click', preventDefault() {}, stopPropagation() {} });
    }

    focus() {}

    querySelector(selector) {
      return this.querySelectorAll(selector)[0] || null;
    }

    querySelectorAll(selector) {
      const out = [];
      const matches = (node) => {
        if (selector.startsWith('.')) {
          return node.classList.contains(selector.slice(1));
        }
        if (selector.startsWith('[') && selector.endsWith(']')) {
          const attr = selector.slice(1, -1);
          return node.attributes.has(attr);
        }
        return node.tagName.toLowerCase() === selector.toLowerCase();
      };
      const walk = (node) => {
        for (const ch of node.children) {
          if (!ch || typeof ch !== 'object') continue;
          if (matches(ch)) out.push(ch);
          walk(ch);
        }
      };
      walk(this);
      return out;
    }
  }

  const overlays = new MiniElement('div');
  overlays.setAttribute('id', 'overlays');
  overlays.isConnected = true;

  const body = new MiniElement('body');
  body.isConnected = true;
  body.append(overlays);

  const documentMock = {
    body,
    documentElement: new MiniElement('html'),
    createElement: (tag) => new MiniElement(tag),
    getElementById: (id) => (id === 'overlays' ? overlays : null),
    querySelector: (sel) => body.querySelector(sel),
    querySelectorAll: (sel) => body.querySelectorAll(sel),
    addEventListener(type, fn) {
      if (!docListeners.has(type)) docListeners.set(type, new Set());
      docListeners.get(type).add(fn);
    },
    removeEventListener(type, fn) {
      docListeners.get(type)?.delete(fn);
    },
    dispatchEvent(ev) {
      const type = typeof ev === 'string' ? ev : ev?.type;
      for (const fn of [...(docListeners.get(type) || [])]) fn(ev);
      return true;
    },
    _listenerCount(type) {
      return docListeners.get(type)?.size || 0;
    },
  };

  const windowMock = {
    __hexUi: null,
    history: { length: 1, back() {}, forward() {} },
    innerWidth: 1280,
    innerHeight: 800,
    addEventListener(type, fn) {
      if (!winListeners.has(type)) winListeners.set(type, new Set());
      winListeners.get(type).add(fn);
    },
    removeEventListener(type, fn) {
      winListeners.get(type)?.delete(fn);
    },
    dispatchEvent(ev) {
      const type = typeof ev === 'string' ? ev : ev?.type;
      for (const fn of [...(winListeners.get(type) || [])]) fn(ev);
      return true;
    },
  };

  return { MiniElement, documentMock, windowMock, body, overlays };
}

test('Req 1: search.js routes classes and fields to /explorer/classes instead of /explorer/types', () => {
  assert.doesNotMatch(searchSrc, /\/explorer\/types/, 'search.js must not reference non-existent /explorer/types route');
  const matches = searchSrc.match(/\/explorer\/classes\?q=/g) || [];
  assert.ok(matches.length >= 2, `expected at least 2 /explorer/classes?q= navigations in search.js, got ${matches.length}`);
});

test('Req 1: class-tree.js navigates to /function/<addr>/overview via Product UI router and displays inferred classFields', async () => {
  const prevDoc = globalThis.document;
  const prevWin = globalThis.window;
  const { documentMock, windowMock } = createMiniDom();
  const navigatedRoutes = [];
  windowMock.__hexUi = {
    router: {
      navigate(path) {
        navigatedRoutes.push(path);
        return true;
      },
    },
  };
  globalThis.document = documentMock;
  globalThis.window = windowMock;
  const prevHistory = globalThis.history;
  const prevRaf = globalThis.requestAnimationFrame;
  const prevCaf = globalThis.cancelAnimationFrame;
  globalThis.history = windowMock.history;
  globalThis.requestAnimationFrame = (fn) => { fn(0); return 1; };
  globalThis.cancelAnimationFrame = () => {};

  try {
    const tree = {
      rootId: 'root',
      stats: { totalFolders: 1, totalFunctions: 1 },
      getChildren(folderId) {
        if (folderId === 'root') {
          return {
            folders: [{ id: 'cls:PlayerController', label: 'PlayerController', source: 'cxx-rtti', functionCount: 1 }],
            functions: [],
            hasMore: false,
          };
        }
        if (folderId === 'cls:PlayerController') {
          return {
            folders: [],
            functions: [0x10004000n],
            hasMore: false,
          };
        }
        return { folders: [], functions: [], hasMore: false };
      },
    };
    const app = {
      symbols: { nameAt: () => 'PlayerController::takeDamage' },
      v6Workbench: {
        getVirtualTree: () => tree,
        getSemanticName: () => null,
        getClassFields: (name) => (name === 'PlayerController' ? {
          className: 'PlayerController',
          fields: [
            { offset: 0x10, name: 'hp', type: 'int32_t', size: 4 },
            { offset: 0x18, name: 'mp', type: 'int32_t', size: 4 },
          ],
        } : null),
      },
    };

    const panel = showClassTree(app);
    const folderBtn = panel.rootEl.querySelector('.class-tree-folder-btn');
    assert.ok(folderBtn, 'folder button must render');
    assert.ok(folderBtn.querySelector('.class-tree-fields-badge'), 'folder row should display field count badge');

    folderBtn.click();
    const fieldsSummary = panel.rootEl.querySelector('.class-tree-fields-summary');
    assert.ok(fieldsSummary, 'expanding folder should render inferred class fields summary');
    assert.match(fieldsSummary.textContent, /2/);
    assert.match(fieldsSummary.textContent, /\+0x10/);
    assert.match(fieldsSummary.textContent, /hp/);

    const funcBtn = panel.rootEl.querySelector('.class-tree-func-btn');
    assert.ok(funcBtn, 'function row must render inside expanded folder');
    funcBtn.click();
    assert.deepEqual(navigatedRoutes, [`/function/${0x10004000n.toString()}/pseudocode`]);
    panel.close();
    await new Promise((r) => setTimeout(r, 260));
  } finally {
    globalThis.document = prevDoc;
    globalThis.window = prevWin;
    globalThis.history = prevHistory;
    globalThis.requestAnimationFrame = prevRaf;
    globalThis.cancelAnimationFrame = prevCaf;
  }
});

test('Req 1: product-base.js wires lazyProductPanel(showClassTree), Explorer classes button, and command menu with _syncAutoReportWasmAnalysis', () => {
  assert.match(productBaseSrc, /const showClassTree = \(\.\.\.args\) => import\('\.\/panels\/class-tree\.js'\)/);
  assert.match(productBaseSrc, /app\?\._syncAutoReportWasmAnalysis\?\.\(\)/);
  assert.match(productBaseSrc, /ui-explorer-class-tree-bar/);
  assert.match(productBaseSrc, /ui-class-tree-btn/);
  assert.match(productBaseSrc, /case 'classtree':/);
});

test('Req 2: classItems merges v6Workbench cxxRtti, unifiedMetadata, and objcMethods and invalidates on hex:wasm-analysis-updated', () => {
  const prevDoc = globalThis.document;
  const { documentMock } = createMiniDom();
  globalThis.document = documentMock;

  try {
    let cxxClasses = [{ className: 'Game::EnemyActor', vtableVa: 0x200000n, methodCount: 5 }];
    const unified = {
      swiftTypes: [{ name: 'WalletService', kind: 'swift', fields: [{ name: 'balance' }] }],
    };
    const objcMethods = [
      { className: 'IAPManager', selector: 'buyProduct:', imp: 0x300000n },
      { className: 'IAPManager', selector: 'restorePurchases', imp: 0x300040n },
    ];
    const app = {
      symbols: { gen: 1 },
      v6Workbench: {
        getCxxRtti: () => ({ classes: cxxClasses }),
        getUnifiedMetadata: () => unified,
        getObjcMethods: () => objcMethods,
      },
    };

    const first = classItems(app, '');
    assert.ok(first.some((c) => c.name === 'Game::EnemyActor' && c.kind === 'cxx'));
    assert.ok(first.some((c) => c.name === 'WalletService' && c.kind === 'swift'));
    assert.ok(first.some((c) => c.name === 'IAPManager' && c.kind === 'objc' && c.methods === 2));

    // Mutate underlying array in-place and simulate hex:wasm-analysis-updated invalidation
    cxxClasses = [
      ...cxxClasses,
      { className: 'Game::BossActor', vtableVa: 0x201000n, methodCount: 9 },
    ];
    documentMock.dispatchEvent({ type: 'hex:wasm-analysis-updated' });

    const second = classItems(app, 'BossActor');
    assert.equal(second.length, 1);
    assert.equal(second[0].name, 'Game::BossActor');
  } finally {
    globalThis.document = prevDoc;
  }
});

test('Req 2: library-code.js classifies via cxxClass.primaryOwner and keys libraryIndexFor cache on getCxxRtti()', async () => {
  let rttiObj = { classes: [] };
  let owner = null;
  const app = {
    symbols: {
      gen: 1,
      funcs: [0x1000n],
      nameAt: () => 'sub_1000',
    },
    v6Workbench: {
      getCxxRtti: () => rttiObj,
      getFunctionEnrichment: (addr) => (addr === 0x1000n && owner ? { cxxClass: { primaryOwner: owner } } : null),
    },
  };

  assert.equal(libraryInfoAt(app, 0x1000n), null);
  const idx1 = await libraryIndexFor(app);
  assert.equal(idx1.foldedCount, 0);

  // Update RTTI reference and primaryOwner to a known library class (Reachability)
  rttiObj = { classes: [{ className: 'Reachability' }] };
  owner = 'Reachability';

  const info = libraryInfoAt(app, 0x1000n);
  assert.ok(info, 'stripped function with known library primaryOwner should classify');
  assert.equal(info.vendor, 'Reachability');
  assert.equal(info.via, 'cxx-rtti');

  const idx2 = await libraryIndexFor(app);
  assert.equal(idx2.foldedCount, 1, 'libraryIndexFor cache must invalidate when getCxxRtti() reference changes');
  assert.ok(idx2.folded.has(0x1000n.toString()));
});

test('Req 2: investigation-report.js nameAt falls back to v6Workbench.getSemanticName()', () => {
  const app = {
    store: { get: (k) => (k === 'fileInfo' ? { name: 'game.bin' } : null) },
    symbols: { nameAt: () => null },
    notes: {
      nameEntries: () => [],
      comments: new Map([[0x4000n.toString(), 'checks license']]),
    },
    v6Workbench: {
      getSemanticName: (addr) => (addr === 0x4000n ? { nameEn: 'verifyLicenseSignature', labelJa: 'ライセンス検証' } : null),
    },
  };
  const model = collectReport(app, { now: new Date('2026-01-01T00:00:00Z') });
  assert.equal(model.functions.length, 1);
  assert.equal(model.functions[0].name, 'verifyLicenseSignature');
  const md = reportMarkdown(model, { ja: false });
  assert.match(md, /verifyLicenseSignature/);
});

test('Req 2 & 3: product-base.js wires renderOverview enrichment, renderPseudocode relocs/mission/sync, flow sync+end, I/O fallback, and Entry Paths nameOf', () => {
  // Overview enrichment + classFields
  assert.match(productBaseSrc, /app\.v6Workbench\?\.getFunctionEnrichment\?\.\(addr\)/);
  assert.match(productBaseSrc, /app\.v6Workbench\?\.getClassFields\?\.\(targetClassName\)/);

  // renderPseudocode fallback relocations & isRelocatableObject
  assert.match(productBaseSrc, /relocations:\s*sliceInfo\?\.relocations \|\| \[\]/);
  assert.match(productBaseSrc, /isRelocatableObject:\s*sliceInfo\?\.filetype === 1/);

  // renderPseudocode fallback markMission & syncAddressFor/setSyncAddress
  const pseudoStart = productBaseSrc.indexOf('const renderPseudocode = (res) => {');
  const pseudoEnd = productBaseSrc.indexOf('const renderPseudocodeTab = async () => {', pseudoStart);
  const pseudoBody = productBaseSrc.slice(pseudoStart, pseudoEnd);
  assert.match(pseudoBody, /markMission\(app,\s*'read-pseudo'\)/);
  assert.match(pseudoBody, /syncAddressFor\(app,\s*addr\)/);
  assert.match(pseudoBody, /setSyncAddress\(app,\s*addr,/);

  // Flow tab text list setSyncAddress + canonical CFG node end
  const flowMatches = productBaseSrc.match(/onClick:\s*node\.addr != null \? \(\) => \{ setSyncAddress\(app, addr, node\.addr\); router\.navigate/g) || [];
  assert.ok(flowMatches.length >= 2, `expected both flow text lists to call setSyncAddress, got ${flowMatches.length}`);
  assert.match(productBaseSrc, /end:\s*b\?\.endAddr \?\? b\?\.end \?\? null/);

  // I/O table text & lines fallback
  assert.match(productBaseSrc, /dec\?\.value\?\.text/);
  assert.match(productBaseSrc, /Array\.isArray\(dec\?\.value\?\.lines\)/);

  // Entry Paths nameOf fallback
  assert.match(productBaseSrc, /const enr = app\.v6Workbench\?\.getFunctionEnrichment\?\.\(a\);/);
  assert.match(productBaseSrc, /if \(enr\?\.displayName\) return enr\.displayName;/);
});

test('Req 3: buildMissionSection re-subscribes notes on hex:notes-attached and subscribes/unsubscribes bookmarks', () => {
  const prevDoc = globalThis.document;
  const prevWin = globalThis.window;
  const { documentMock, windowMock, body } = createMiniDom();
  globalThis.document = documentMock;
  globalThis.window = windowMock;

  try {
    let notesSub1Removed = false;
    let notesSub2Listeners = new Set();
    let notesSub2Removed = false;
    let bookmarkListeners = new Set();
    let bookmarkUnsubbed = false;

    const app = {
      store: { get: () => null },
      notes: {
        names: new Map(),
        comments: new Map(),
        subscribe: () => () => { notesSub1Removed = true; },
      },
      bookmarks: {
        list: () => [],
        subscribe: (fn) => {
          bookmarkListeners.add(fn);
          return () => { bookmarkUnsubbed = true; bookmarkListeners.delete(fn); };
        },
      },
    };

    const el = buildMissionSection(app, { navigate() {} });
    body.append(el);
    assert.equal(bookmarkListeners.size, 1, 'bookmarks.subscribe must be attached');

    // Simulate attaching a new NoteStore and firing hex:notes-attached
    app.notes = {
      names: new Map([['4096', 'customFn']]),
      comments: new Map(),
      subscribe: (fn) => {
        notesSub2Listeners.add(fn);
        return () => { notesSub2Removed = true; notesSub2Listeners.delete(fn); };
      },
    };
    documentMock.dispatchEvent({ type: 'hex:notes-attached' });
    assert.equal(notesSub1Removed, true, 'previous notes subscription must be cleaned up on hex:notes-attached');
    assert.equal(notesSub2Listeners.size, 1, 'new notes subscription must be attached on hex:notes-attached');

    // Cleanup removes both notes and bookmarks subscriptions
    el._cleanupMission();
    assert.equal(notesSub2Removed, true);
    assert.equal(bookmarkUnsubbed, true);
  } finally {
    globalThis.document = prevDoc;
    globalThis.window = prevWin;
  }
});

test('Req 4: Resilience Product UI saveError badge, remote-sync + calls/flow refresh, capture shortcut preventDefault, and integrity-banner CSS', () => {
  // .ui-product-chrome saveError badge
  assert.match(productBaseSrc, /const saveErrorBadge = h\('span', 'ui-chrome-save-error status-save-error'\);/);
  assert.match(productBaseSrc, /app\.store\?\.get\?\.\('saveError'\)/);
  assert.match(productBaseSrc, /'saveError' in patch/);
  assert.match(productBaseSrc, /chrome\.append\(saveErrorBadge, more\);/);

  // notes.subscribe remote-sync & comment/var/type/struct -> syncLiveName(force)
  assert.match(productBaseSrc, /ev\?\.remote/);
  assert.match(productBaseSrc, /ev\?\.kind === 'remote-sync'/);
  assert.match(productBaseSrc, /ev\?\.kind === 'comment'/);
  assert.match(productBaseSrc, /ev\?\.kind === 'var'/);
  assert.match(productBaseSrc, /ev\?\.kind === 'type'/);
  assert.match(productBaseSrc, /ev\?\.kind === 'struct'/);

  // refreshActiveTabOnRename redraws calls and flow
  const refreshStart = productBaseSrc.indexOf('refreshActiveTabOnRename = () => {');
  const refreshEnd = productBaseSrc.indexOf('};', refreshStart) + 2;
  const refreshBody = productBaseSrc.slice(refreshStart, refreshEnd);
  assert.match(refreshBody, /tab === 'calls'[\s\S]*renderCalls\(\)/);
  assert.match(refreshBody, /tab === 'flow'[\s\S]*renderFlowTab\(\)/);

  // capture-phase shortcut guards isFileLoading without blocking browser keys (Tab/F5/Cmd+R)
  assert.match(productBaseSrc, /if \(isFileLoading\(app\)\) return;/);

  // CSS rules for .integrity-banner
  assert.match(appCssSrc, /\.integrity-banner\s*\{[^}]*flex:\s*0 0 auto;/);
  assert.match(
    mobileCssSrc,
    /@media \(max-width: 899px\) and \(orientation: landscape\) and \(max-height: 480px\)\s*\{[\s\S]*?\.integrity-banner\s*\{[^}]*padding-right:/,
  );
});
