import { describe, it, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';

/**
 * Lightweight Mock DOM for Node testing (tracks innerHTML mutations to assert XSS safety).
 */
function installMockDom(lang = 'ja') {
  let innerHtmlAssignments = 0;

  class MockClassList {
    constructor(node) {
      this._node = node;
      this._set = new Set();
    }
    add(...names) {
      for (const n of names) if (n) this._set.add(n);
      this._sync();
    }
    remove(...names) {
      for (const n of names) this._set.delete(n);
      this._sync();
    }
    contains(name) {
      return this._set.has(name);
    }
    _sync() {
      this._node._className = [...this._set].join(' ');
    }
    _fromString(str) {
      this._set = new Set(String(str || '').split(/\s+/).filter(Boolean));
    }
  }

  class MockElement {
    constructor(tagName) {
      this.tagName = String(tagName || 'div').toUpperCase();
      this.childNodes = [];
      this.parentNode = null;
      this.attributes = new Map();
      this.listeners = new Map();
      this.style = {};
      this.dataset = {};
      this.value = '';
      this.disabled = false;
      this.tabIndex = 0;
      this.id = '';
      this._textContent = '';
      this._className = '';
      this.classList = new MockClassList(this);
      this.isConnected = false;
    }

    get className() { return this._className; }
    set className(val) {
      this._className = String(val || '');
      this.classList._fromString(this._className);
    }

    get textContent() {
      if (this.childNodes.length === 0) return this._textContent;
      return this._textContent + this.childNodes.map((c) => c.textContent).join('');
    }
    set textContent(val) {
      this._textContent = val == null ? '' : String(val);
      this.childNodes = [];
    }

    get innerHTML() { return ''; }
    set innerHTML(_val) {
      innerHtmlAssignments++;
      throw new Error('XSS violation: innerHTML must never be assigned in class-tree.js');
    }

    get children() { return this.childNodes; }

    append(...nodes) {
      for (const n of nodes) {
        if (n == null) continue;
        if (typeof n === 'string') {
          const span = new MockElement('#text');
          span._textContent = n;
          span.parentNode = this;
          span.isConnected = this.isConnected;
          this.childNodes.push(span);
        } else {
          if (n.parentNode) n.remove();
          n.parentNode = this;
          this._propagateConnected(n, this.isConnected);
          this.childNodes.push(n);
        }
      }
    }

    appendChild(n) {
      this.append(n);
      return n;
    }

    replaceChildren(...nodes) {
      for (const c of this.childNodes) {
        c.parentNode = null;
        this._propagateConnected(c, false);
      }
      this.childNodes = [];
      this.append(...nodes);
    }

    remove() {
      if (!this.parentNode) return;
      const idx = this.parentNode.childNodes.indexOf(this);
      if (idx >= 0) this.parentNode.childNodes.splice(idx, 1);
      this.parentNode = null;
      this._propagateConnected(this, false);
    }

    _propagateConnected(node, connected) {
      node.isConnected = connected;
      for (const c of node.childNodes) this._propagateConnected(c, connected);
    }

    setAttribute(name, value) {
      this.attributes.set(name, String(value));
      if (name === 'id') this.id = String(value);
      if (name === 'class') this.className = String(value);
    }
    getAttribute(name) {
      return this.attributes.has(name) ? this.attributes.get(name) : null;
    }
    removeAttribute(name) {
      this.attributes.delete(name);
    }

    addEventListener(type, fn) {
      if (!this.listeners.has(type)) this.listeners.set(type, []);
      this.listeners.get(type).push(fn);
    }
    removeEventListener(type, fn) {
      const list = this.listeners.get(type);
      if (!list) return;
      const idx = list.indexOf(fn);
      if (idx >= 0) list.splice(idx, 1);
    }
    dispatchEvent(event) {
      const list = this.listeners.get(event.type) || [];
      for (const fn of [...list]) fn(event);
      return true;
    }
    click() {
      this.dispatchEvent({ type: 'click', target: this, preventDefault() {}, stopPropagation() {} });
    }
    focus() {}

    _matches(selector) {
      if (selector.startsWith('.')) {
        return this.classList.contains(selector.slice(1));
      }
      const attrEq = /^\[([^=\]]+)="([^"]*)"\]$/.exec(selector);
      if (attrEq) {
        return this.getAttribute(attrEq[1]) === attrEq[2];
      }
      const attrExists = /^\[([^=\]]+)\]$/.exec(selector);
      if (attrExists) {
        return this.attributes.has(attrExists[1]);
      }
      return this.tagName === selector.toUpperCase();
    }

    querySelectorAll(selector) {
      const out = [];
      const walk = (node) => {
        for (const c of node.childNodes) {
          if (c._matches(selector)) out.push(c);
          walk(c);
        }
      };
      walk(this);
      return out;
    }

    querySelector(selector) {
      return this.querySelectorAll(selector)[0] || null;
    }
  }

  const overlays = new MockElement('div');
  overlays.id = 'overlays';
  overlays.isConnected = true;

  const docEl = new MockElement('html');
  docEl.lang = lang;
  docEl.isConnected = true;

  const mockDocument = {
    documentElement: docEl,
    body: overlays,
    activeElement: null,
    createElement: (tag) => new MockElement(tag),
    getElementById: (id) => (id === 'overlays' ? overlays : null),
    addEventListener() {},
    removeEventListener() {},
  };

  const prevDoc = globalThis.document;
  const prevWin = globalThis.window;
  const prevRaf = globalThis.requestAnimationFrame;

  globalThis.document = mockDocument;
  globalThis.window = {
    addEventListener() {},
    removeEventListener() {},
    __hexUi: null,
  };
  globalThis.requestAnimationFrame = () => 0;

  return {
    overlays,
    docEl,
    getInnerHtmlAssignments: () => innerHtmlAssignments,
    restore() {
      globalThis.document = prevDoc;
      globalThis.window = prevWin;
      globalThis.requestAnimationFrame = prevRaf;
    },
  };
}

function createFilterTestTree(overrides = {}) {
  const sdkSpecs = [
    // 3+ class ObjC SDK prefix clusters learned via vendors.js
    ['cls:GADBannerView', 'GADBannerView', 'class', 'objc', [0x100200000n, 0x100200040n]],
    ['cls:GADRequest', 'GADRequest', 'class', 'objc', [0x100200100n]],
    ['cls:GADResponseInfo', 'GADResponseInfo', 'class', 'objc', [0x100200140n]],
    ['cls:FBAdView', 'FBAdView', 'class', 'objc', [0x100200200n]],
    ['cls:FBSDKCoreKit', 'FBSDKCoreKit', 'class', 'objc', [0x100200300n]],
    ['cls:FBSDKLoginManager', 'FBSDKLoginManager', 'class', 'objc', [0x100200340n]],
    ['cls:FBSDKShareKit', 'FBSDKShareKit', 'class', 'objc', [0x100200380n]],
    ['cls:ISBannerAdapter', 'ISBannerAdapter', 'class', 'objc', [0x100200400n]],
    ['cls:ISConfiguration', 'ISConfiguration', 'class', 'objc', [0x100200440n]],
    ['cls:ISRewardedAd', 'ISRewardedAd', 'class', 'objc', [0x100200480n]],
    ['cls:UADSWebView', 'UADSWebView', 'class', 'objc', [0x100200500n]],
    ['cls:UADSLoadModule', 'UADSLoadModule', 'class', 'objc', [0x100200540n]],
    ['cls:UADSShowModule', 'UADSShowModule', 'class', 'objc', [0x100200580n]],
    ['cls:OMIDAdSession', 'OMIDAdSession', 'class', 'objc', [0x100200600n]],
    ['cls:OMIDScriptInjector', 'OMIDScriptInjector', 'class', 'objc', [0x100200640n]],
    ['cls:OMIDPartner', 'OMIDPartner', 'class', 'objc', [0x100200680n]],
    // Direct SDK namespaces matched via vendors.js
    ['ns:cocos2d', 'cocos2d', 'namespace', 'cxx-rtti', [0x100200700n]],
    ['ns:absl', 'absl', 'namespace', 'cxx-rtti', [0x100200800n]],
    ['ns:Firebase', 'Firebase', 'namespace', 'objc', [0x100200900n]],
    ['ns:AppLovin', 'AppLovin', 'namespace', 'objc', [0x100200a00n]],
    ['ns:UnityAds', 'UnityAds', 'namespace', 'objc', [0x100200b00n]],
  ];

  const nodes = new Map([
    ['root', {
      id: 'root', parentId: null, kind: 'root', label: 'Root', fullPath: '',
      source: 'cxx-rtti', confidence: 'high', functionCount: 28,
      childFolderIds: ['ns:Game', ...sdkSpecs.map(([id]) => id)],
      functionAddrs: [],
    }],
    ['ns:Game', {
      id: 'ns:Game', parentId: 'root', kind: 'namespace', label: 'Game', fullPath: 'Game',
      source: 'cxx-rtti', confidence: 'high', functionCount: 6,
      childFolderIds: ['cls:Game::Player'],
      functionAddrs: [],
    }],
    ['cls:Game::Player', {
      id: 'cls:Game::Player', parentId: 'ns:Game', kind: 'class', label: 'Player', fullPath: 'Game::Player',
      source: 'cxx-rtti', confidence: 'high', functionCount: 6,
      childFolderIds: [],
      functionAddrs: [
        { addr: 0x100100000n, size: 128, source: 'cxx-rtti' },       // normal app function
        { addr: 0x100100080n, size: 8, source: 'cxx-rtti' },         // tiny via map (thunk)
        { addr: 0x100100088n, size: 12, source: 'cxx-rtti' },        // tiny via map (getter)
        { addr: 0x100100094n, size: 16, source: 'cxx-rtti' },        // tiny via fn.size <= 16 fallback
        { addr: 0x100100100n, size: 64, source: 'va-locality-class' }, // VA-locality via fn.source
        0x100100200n,                                                  // VA-locality via tree hook / map
      ],
    }],
  ]);
  for (const [id, label, kind, source, functionAddrs] of sdkSpecs) {
    nodes.set(id, {
      id, parentId: 'root', kind, label, fullPath: label,
      source, confidence: 'high', functionCount: functionAddrs.length,
      childFolderIds: [], functionAddrs,
    });
  }

  const base = {
    rootId: 'root',
    nodes,
    completeness: 'complete',
    truncated: false,
    stats: { totalFolders: nodes.size, totalFunctions: 15 },
    getChildren(folderId, { offset = 0, limit = 100 } = {}) {
      const node = nodes.get(folderId);
      if (!node) return { folders: [], functions: [], totalFolders: 0, totalFunctions: 0, hasMore: false };
      const allFolders = node.childFolderIds.map((id) => nodes.get(id)).filter(Boolean);
      const allFuncs = node.functionAddrs;
      const combined = [
        ...allFolders.map((f) => ({ type: 'folder', value: f })),
        ...allFuncs.map((a) => ({ type: 'func', value: a })),
      ];
      const slice = combined.slice(offset, offset + limit);
      return {
        folders: slice.filter((x) => x.type === 'folder').map((x) => x.value),
        functions: slice.filter((x) => x.type === 'func').map((x) => x.value),
        totalFolders: allFolders.length,
        totalFunctions: allFuncs.length,
        hasMore: offset + slice.length < combined.length,
      };
    },
    search(query, { limit = 50 } = {}) {
      const q = String(query || '').toLowerCase();
      const matches = [];
      for (const n of nodes.values()) {
        if (n.id === 'root') continue;
        if (n.fullPath.toLowerCase().includes(q) || n.label.toLowerCase().includes(q)) {
          matches.push({
            kind: 'folder',
            nodeId: n.id,
            label: n.label,
            fullPath: n.fullPath,
            confidence: n.confidence,
          });
        }
      }
      if (q.includes('view') || q.includes('player') || q.includes('all')) {
        matches.push(
          {
            kind: 'function',
            nodeId: 'cls:Game::Player',
            label: 'Player::update',
            fullPath: 'Game::Player',
            addr: 0x100100000n,
            size: 128,
            confidence: 'high',
          },
          {
            kind: 'function',
            nodeId: 'cls:Game::Player',
            label: 'Player::getHpThunk',
            fullPath: 'Game::Player',
            addr: 0x100100080n,
            size: 8,
            confidence: 'high',
          },
          {
            kind: 'function',
            nodeId: 'cls:Game::Player',
            label: 'Player::nearbyHelper',
            fullPath: 'Game::Player',
            addr: 0x100100100n,
            size: 64,
            source: 'va-locality-ns',
            confidence: 'medium',
          },
          {
            kind: 'function',
            nodeId: 'cls:GADBannerView',
            label: '-[GADBannerView loadRequest:]',
            fullPath: 'GADBannerView',
            addr: 0x100200000n,
            size: 96,
            confidence: 'high',
          },
        );
      }
      return { matches: matches.slice(0, limit) };
    },
  };

  return Object.assign(base, overrides);
}

const { showClassTree } = await import('../js/ui/panels/class-tree.js');
const { buildVirtualFolderTree } = await import('../js/analysis/virtual-tree.js');
const { classifyTinyFunctions } = await import('../js/analysis/tiny-func-classifier.js');
const { setLang } = await import('../js/i18n.js');

describe('ui/panels/class-tree filters and badges', () => {
  let dom;

  beforeEach(() => {
    dom = installMockDom('ja');
  });

  afterEach(async () => {
    setLang('ja');
    await new Promise((resolve) => setTimeout(resolve, 25));
    dom.restore();
  });

  it('defaults both filter toggles to OFF and preserves all folders', () => {
    const tree = createFilterTestTree();
    const app = { v6Workbench: { getVirtualTree: () => tree } };
    const handle = showClassTree(app);

    const sdkBtn = handle.rootEl.querySelector('[data-filter="hide-sdk"]');
    const tinyBtn = handle.rootEl.querySelector('[data-filter="hide-tiny"]');
    assert.ok(sdkBtn, 'SDK filter toggle button must exist');
    assert.ok(tinyBtn, 'Tiny filter toggle button must exist');
    assert.equal(sdkBtn.getAttribute('aria-pressed'), 'false');
    assert.equal(tinyBtn.getAttribute('aria-pressed'), 'false');

    // All 22 root folders should be visible when toggle is OFF
    const folders = handle.treeContainer.querySelectorAll('.class-tree-folder-item');
    assert.equal(folders.length, 22);
    assert.ok(handle.treeContainer.querySelector('[data-folder-id="ns:Game"]'));
    assert.ok(handle.treeContainer.querySelector('[data-folder-id="cls:GADBannerView"]'));
    assert.ok(handle.treeContainer.querySelector('[data-folder-id="cls:FBAdView"]'));

    assert.equal(dom.getInnerHtmlAssignments(), 0);
    handle.close();
  });

  it('REG-NAME-NO-ACTION: a real symbol stands before a name that only repeats the class', () => {
    const at = [0x1000n, 0x2000n, 0x3000n, 0x4000n];
    const naming = (labelJa, nameEn) => ({ naming: { labelJa, nameEn, confidence: 'medium', reasons: [] } });
    const only = naming('ISAdapter のメソッド（処理は未確定）', 'methodOfISAdapter');
    const cards = new Map([[at[0], only], [at[1], only], [at[2], naming('データの読み込み', 'loadData')], [at[3], only]]);
    const names = new Map([[at[0], '-[ISAdapter version]'], [at[1], 'sub_2000'], [at[2], '-[ISAdapter load]']]);
    const tree = { rootId: 'root', nodes: new Map([['root', { id: 'root', functionAddrs: at }]]), stats: {},
      getChildren: () => ({ folders: [], functions: at, totalFolders: 0, totalFunctions: at.length, hasMore: false }),
      search: () => ({ matches: [] }) };
    const handle = showClassTree({ symbols: { nameAt: addr => names.get(addr) ?? null },
      v6Workbench: { getVirtualTree: () => tree, getSemanticName: addr => cards.get(addr) ?? null } });
    const rows = handle.treeContainer.querySelectorAll('.class-tree-func-item').map(li => li.textContent);
    assert.equal(rows.length, at.length);
    assert.ok(rows[0].includes('-[ISAdapter version]') && !rows[0].includes('処理は未確定'), rows[0]);
    for (const i of [1, 3]) assert.ok(rows[i].includes('ISAdapter のメソッド（処理は未確定）'), rows[i]);
    assert.ok(rows[2].includes('データの読み込み'), rows[2]);
    handle.close();
  });

  it('SDK toggle hides vendor folders (GAD*, FB*, IS*, UADS*, OMID*, cocos2d, absl, Firebase, AppLovin, UnityAds) while keeping Game and updates status count', () => {
    const tree = createFilterTestTree();
    const app = { v6Workbench: { getVirtualTree: () => tree } };
    const handle = showClassTree(app);

    const sdkBtn = handle.rootEl.querySelector('[data-filter="hide-sdk"]');
    sdkBtn.click();

    assert.equal(sdkBtn.getAttribute('aria-pressed'), 'true');
    assert.equal(sdkBtn.classList.contains('is-active'), true);

    const folders = handle.treeContainer.querySelectorAll('.class-tree-folder-item');
    assert.equal(folders.length, 1, 'Only Game folder should remain visible');
    assert.ok(handle.treeContainer.querySelector('[data-folder-id="ns:Game"]'));
    assert.equal(handle.treeContainer.querySelector('[data-folder-id="cls:GADBannerView"]'), null);
    assert.equal(handle.treeContainer.querySelector('[data-folder-id="cls:GADRequest"]'), null);
    assert.equal(handle.treeContainer.querySelector('[data-folder-id="cls:FBAdView"]'), null);
    assert.equal(handle.treeContainer.querySelector('[data-folder-id="ns:cocos2d"]'), null);
    assert.equal(handle.treeContainer.querySelector('[data-folder-id="ns:AppLovin"]'), null);
    assert.equal(handle.treeContainer.querySelector('[data-folder-id="ns:UnityAds"]'), null);
    assert.equal(handle.treeContainer.querySelector('[data-folder-id="ns:cocos2d"]'), null);
    assert.equal(handle.treeContainer.querySelector('[data-folder-id="ns:absl"]'), null);
    assert.equal(handle.treeContainer.querySelector('[data-folder-id="ns:Firebase"]'), null);

    const status = handle.rootEl.querySelector('.class-tree-status');
    assert.match(status.textContent, /SDK 21 件非表示|21 SDK hidden/);

    // Toggle back OFF -> all folders return
    sdkBtn.click();
    assert.equal(sdkBtn.getAttribute('aria-pressed'), 'false');
    assert.equal(handle.treeContainer.querySelectorAll('.class-tree-folder-item').length, 22);

    handle.close();
  });

  it('SDK toggle filters vendor folders and vendor functions out of search results', () => {
    const tree = createFilterTestTree();
    const app = { v6Workbench: { getVirtualTree: () => tree } };
    const handle = showClassTree(app);

    handle.searchInput.value = 'view';
    handle.searchInput.dispatchEvent({ type: 'keydown', key: 'Enter' });

    const hitsBefore = handle.rootEl.querySelectorAll('.class-tree-search-hit');
    // Folders matching 'view': GADBannerView, FBAdView, UADSWebView (3) + 4 function hits = 7
    assert.equal(hitsBefore.length, 7);

    // Enable SDK toggle while in search mode
    const sdkBtn = handle.rootEl.querySelector('[data-filter="hide-sdk"]');
    sdkBtn.click();

    const hitsAfter = handle.rootEl.querySelectorAll('.class-tree-search-hit');
    // Only the 3 Game::Player functions should remain (GADBannerView folder + fn, FBAdView, UADSWebView filtered out)
    assert.equal(hitsAfter.length, 3);
    for (const hit of hitsAfter) {
      assert.doesNotMatch(hit.textContent, /GADBannerView|FBAdView|UADSWebView/);
    }

    const status = handle.rootEl.querySelector('.class-tree-status');
    assert.match(status.textContent, /SDK 4 件非表示|4 SDK hidden/);

    handle.close();
  });

  it('tiny-function toggle shows compact badges when OFF and hides tiny stubs when ON (supports Map, {byAddress}, and fn.size <= 16)', () => {
    const tinyMap = new Map([
      [0x100100080n, { kind: 'thunk', label: 'thunk', size: 8 }],
      ['0x100100088', { kind: 'getter', label: 'getter', size: 12 }],
    ]);
    const tree = createFilterTestTree();
    const app = { v6Workbench: { getVirtualTree: () => tree } };
    const handle = showClassTree(app, { tinyFunctions: { byAddress: tinyMap } });

    // Expand Game -> Player
    handle.treeContainer.querySelector('[data-folder-id="ns:Game"]').querySelector('.class-tree-folder-btn').click();
    handle.treeContainer.querySelector('[data-folder-id="cls:Game::Player"]').querySelector('.class-tree-folder-btn').click();

    // All 6 functions visible when toggle is OFF
    const fnRowsOff = handle.treeContainer.querySelectorAll('.class-tree-func-item');
    assert.equal(fnRowsOff.length, 6);

    // Verify tiny pill badges appear on the 3 tiny rows (thunk, getter, and size<=16 fallback 'tiny')
    const tinyBadges = handle.treeContainer.querySelectorAll('.class-tree-badge-tiny');
    assert.equal(tinyBadges.length, 3);
    const badgeTexts = tinyBadges.map((b) => b.textContent);
    assert.deepEqual(badgeTexts, ['thunk', 'getter', 'tiny']);

    // Enable tiny-function filter toggle
    const tinyBtn = handle.rootEl.querySelector('[data-filter="hide-tiny"]');
    tinyBtn.click();
    assert.equal(tinyBtn.getAttribute('aria-pressed'), 'true');

    // Re-expand Game -> Player and verify only 3 non-tiny functions remain
    handle.treeContainer.querySelector('[data-folder-id="ns:Game"]').querySelector('.class-tree-folder-btn').click();
    handle.treeContainer.querySelector('[data-folder-id="cls:Game::Player"]').querySelector('.class-tree-folder-btn').click();

    const fnRowsOn = handle.treeContainer.querySelectorAll('.class-tree-func-item');
    assert.equal(fnRowsOn.length, 3);
    assert.equal(handle.treeContainer.querySelectorAll('.class-tree-badge-tiny').length, 0);

    const status = handle.rootEl.querySelector('.class-tree-status');
    assert.match(status.textContent, /極小 3 件非表示|3 tiny hidden/);

    // Verify search results also hide tiny function hits when toggle is ON
    handle.searchInput.value = 'player';
    handle.searchInput.dispatchEvent({ type: 'keydown', key: 'Enter' });
    const searchHits = handle.rootEl.querySelectorAll('.class-tree-search-hit');
    const hitTexts = searchHits.map((h) => h.textContent);
    assert.equal(hitTexts.some((t) => t.includes('Player::getHpThunk')), false, 'tiny function must be hidden in search');
    assert.equal(hitTexts.some((t) => t.includes('Player::update')), true, 'normal function must remain in search');

    handle.close();
  });

  it('respects opts.hideSdk and opts.hideTiny initial state and tree.tinyFunctions', () => {
    const tree = createFilterTestTree({
      tinyFunctions: new Map([
        [0x100100080n, { kind: 'ret', size: 4 }],
      ]),
    });
    const app = { v6Workbench: { getVirtualTree: () => tree } };
    const handle = showClassTree(app, { hideSdk: true, hideTiny: true });

    assert.equal(handle.rootEl.querySelector('[data-filter="hide-sdk"]').getAttribute('aria-pressed'), 'true');
    assert.equal(handle.rootEl.querySelector('[data-filter="hide-tiny"]').getAttribute('aria-pressed'), 'true');
    assert.equal(handle.treeContainer.querySelectorAll('.class-tree-folder-item').length, 1);

    handle.treeContainer.querySelector('[data-folder-id="ns:Game"]').querySelector('.class-tree-folder-btn').click();
    handle.treeContainer.querySelector('[data-folder-id="cls:Game::Player"]').querySelector('.class-tree-folder-btn').click();
    assert.equal(handle.treeContainer.querySelectorAll('.class-tree-func-item').length, 3);

    handle.close();
  });

  it('renders subtle VA-locality badge from fn.source, tree.getFunctionSource, and tree.vaLocalityByAddr (ja & en)', () => {
    // 1. Japanese locale with fn.source ('va-locality-class') + tree.getFunctionSource ('va-locality-ns')
    const treeJa = createFilterTestTree({
      getFunctionSource(addr) {
        if (addr === 0x100100200n) return 'va-locality-ns';
        return 'cxx-rtti';
      },
    });
    const appJa = { v6Workbench: { getVirtualTree: () => treeJa } };
    const handleJa = showClassTree(appJa);

    handleJa.treeContainer.querySelector('[data-folder-id="ns:Game"]').querySelector('.class-tree-folder-btn').click();
    handleJa.treeContainer.querySelector('[data-folder-id="cls:Game::Player"]').querySelector('.class-tree-folder-btn').click();

    const vaBadgesJa = handleJa.treeContainer.querySelectorAll('.class-tree-badge-va-locality');
    assert.equal(vaBadgesJa.length, 2);
    assert.equal(vaBadgesJa[0].textContent, '隣接推定');
    assert.equal(vaBadgesJa[0].getAttribute('data-va-locality'), 'va-locality-class');
    assert.equal(vaBadgesJa[1].textContent, '隣接推定');
    assert.equal(vaBadgesJa[1].getAttribute('data-va-locality'), 'va-locality-ns');
    handleJa.close();

    // 2. English locale with tree.vaLocalityByAddr Map
    setLang('en');
    dom.docEl.lang = 'en';
    const treeEn = createFilterTestTree({
      vaLocalityByAddr: new Map([
        [0x100100200n, 'va-locality-class'],
      ]),
    });
    const appEn = { v6Workbench: { getVirtualTree: () => treeEn } };
    const handleEn = showClassTree(appEn);

    handleEn.treeContainer.querySelector('[data-folder-id="ns:Game"]').querySelector('.class-tree-folder-btn').click();
    handleEn.treeContainer.querySelector('[data-folder-id="cls:Game::Player"]').querySelector('.class-tree-folder-btn').click();

    const vaBadgesEn = handleEn.treeContainer.querySelectorAll('.class-tree-badge-va-locality');
    assert.equal(vaBadgesEn.length, 2);
    assert.equal(vaBadgesEn[0].textContent, 'nearby');
    assert.equal(vaBadgesEn[1].textContent, 'nearby');

    // Also verify VA-locality badge renders in search results
    handleEn.searchInput.value = 'player';
    handleEn.searchInput.dispatchEvent({ type: 'keydown', key: 'Enter' });
    const searchVaBadges = handleEn.rootEl.querySelector('.class-tree-search-results').querySelectorAll('.class-tree-badge-va-locality');
    assert.equal(searchVaBadges.length, 1);
    assert.equal(searchVaBadges[0].textContent, 'nearby');

    assert.equal(dom.getInnerHtmlAssignments(), 0);
    handleEn.close();
  });

  it('re-renders tree DOM when filters are toggled in search mode and search is later cleared', () => {
    const tree = createFilterTestTree();
    const app = { v6Workbench: { getVirtualTree: () => tree } };
    const handle = showClassTree(app);

    // Initially all 12 root folders are rendered in tree DOM
    assert.equal(handle.treeContainer.querySelectorAll('.class-tree-folder-item').length, 22);

    // Enter search mode
    handle.searchInput.value = 'view';
    handle.searchInput.dispatchEvent({ type: 'keydown', key: 'Enter' });
    assert.equal(handle.treeContainer.style.display, 'none');

    // Toggle SDK filter ON while in search mode
    const sdkBtn = handle.rootEl.querySelector('[data-filter="hide-sdk"]');
    sdkBtn.click();
    assert.equal(sdkBtn.getAttribute('aria-pressed'), 'true');

    // Clear search via Clear button -> tree DOM must be re-rendered with SDK filter applied
    const clearBtn = handle.rootEl.querySelector('.class-tree-clear-btn');
    clearBtn.click();
    assert.equal(handle.treeContainer.style.display, '');
    const foldersAfterClear = handle.treeContainer.querySelectorAll('.class-tree-folder-item');
    assert.equal(foldersAfterClear.length, 1, 'Stale SDK folders must not remain after clearing search');
    assert.ok(handle.treeContainer.querySelector('[data-folder-id="ns:Game"]'));
    assert.equal(handle.treeContainer.querySelector('[data-folder-id="cls:GADBannerView"]'), null);

    // Re-enter search mode, toggle SDK filter back OFF, then clear via Escape
    handle.searchInput.value = 'player';
    handle.searchInput.dispatchEvent({ type: 'keydown', key: 'Enter' });
    sdkBtn.click();
    assert.equal(sdkBtn.getAttribute('aria-pressed'), 'false');

    handle.searchInput.dispatchEvent({ type: 'keydown', key: 'Escape' });
    assert.equal(handle.treeContainer.querySelectorAll('.class-tree-folder-item').length, 22);

    assert.equal(dom.getInnerHtmlAssignments(), 0);
    handle.close();
  });

  it('does not falsely flag common app/game names, nested leaf names, or cluster-only app prefixes as SDKs', () => {
    const appNames = [
      'ALPlayer', 'ADJMatrix', 'ADJRenderer', 'ADJConfigurableWidget',
      'GAME', 'GAMEPLAY', 'GAME_CORE',
      'FIRE', 'FIREBALL',
      'PAGE', 'PAGER',
      'FBO', 'FBXLoader',
      'ISPlayer', 'ISO8601',
    ];
    const clusterAppNames = Array.from({ length: 12 }, (_, i) => `MYAPController${i}`);

    const nodes = new Map([
      ['root', {
        id: 'root', parentId: null, kind: 'root', label: 'Root', fullPath: '',
        source: 'cxx-rtti', confidence: 'high', functionCount: 32,
        childFolderIds: [
          ...appNames.map((n) => `cls:${n}`),
          ...clusterAppNames.map((n) => `cls:${n}`),
          'ns:Game',
          'ns:boost',
          'cls:FIRApp',
          'cls:GADBannerView',
          'cls:ADJActivityHandler',
          'cls:ADJConfig',
          'ns:cocos2d',
        ],
        functionAddrs: [],
      }],
      ['ns:Game', {
        id: 'ns:Game', parentId: 'root', kind: 'namespace', label: 'Game', fullPath: 'Game',
        source: 'cxx-rtti', confidence: 'high', functionCount: 2,
        childFolderIds: ['cls:Game::Boost', 'cls:Game::Character::Spine'],
        functionAddrs: [],
      }],
      ['cls:Game::Boost', {
        id: 'cls:Game::Boost', parentId: 'ns:Game', kind: 'class', label: 'Boost', fullPath: 'Game::Boost',
        source: 'cxx-rtti', confidence: 'high', functionCount: 1,
        childFolderIds: [], functionAddrs: [0x100500000n],
      }],
      ['cls:Game::Character::Spine', {
        id: 'cls:Game::Character::Spine', parentId: 'ns:Game', kind: 'class', label: 'Spine', fullPath: 'Game::Character::Spine',
        source: 'cxx-rtti', confidence: 'high', functionCount: 1,
        childFolderIds: [], functionAddrs: [0x100500100n],
      }],
      ['ns:boost', {
        id: 'ns:boost', parentId: 'root', kind: 'namespace', label: 'boost', fullPath: 'boost',
        source: 'cxx-rtti', confidence: 'high', functionCount: 1,
        childFolderIds: [], functionAddrs: [0x100600000n],
      }],
      ['cls:FIRApp', {
        id: 'cls:FIRApp', parentId: 'root', kind: 'class', label: 'FIRApp', fullPath: 'FIRApp',
        source: 'objc', confidence: 'high', functionCount: 1,
        childFolderIds: [], functionAddrs: [0x100600100n],
      }],
      ['ns:cocos2d', {
        id: 'ns:cocos2d', parentId: 'root', kind: 'namespace', label: 'cocos2d', fullPath: 'cocos2d',
        source: 'cxx-rtti', confidence: 'high', functionCount: 1,
        childFolderIds: [], functionAddrs: [0x100600200n],
      }],
      ...['ADJActivityHandler', 'ADJConfig'].map((n) => ['cls:' + n, {
        id:'cls:' + n, parentId:'root', kind:'class', label:n, fullPath:n,
        source:'objc', confidence:'high', functionCount:1, childFolderIds:[], functionAddrs:[0x100600220n],
      }]),
      ['cls:GADBannerView', {
        id: 'cls:GADBannerView', parentId: 'root', kind: 'class', label: 'GADBannerView', fullPath: 'GADBannerView',
        source: 'objc', confidence: 'high', functionCount: 1,
        childFolderIds: [], functionAddrs: [0x100600300n],
      }],
    ]);
    for (const n of [...appNames, ...clusterAppNames]) {
      nodes.set(`cls:${n}`, {
        id: `cls:${n}`, parentId: 'root', kind: 'class', label: n, fullPath: n,
        source: 'cxx-rtti', confidence: 'high', functionCount: 1,
        childFolderIds: [], functionAddrs: [0x100700000n],
      });
    }

    const tree = createFilterTestTree({
      nodes,
      getChildren(folderId, { offset = 0, limit = 100 } = {}) {
        const node = nodes.get(folderId);
        if (!node) return { folders: [], functions: [], totalFolders: 0, totalFunctions: 0, hasMore: false };
        const allFolders = node.childFolderIds.map((id) => nodes.get(id)).filter(Boolean);
        const slice = allFolders.slice(offset, offset + limit);
        return {
          folders: slice,
          functions: [],
          totalFolders: allFolders.length,
          totalFunctions: 0,
          hasMore: offset + slice.length < allFolders.length,
        };
      },
    });

    const app = { v6Workbench: { getVirtualTree: () => tree } };
    const handle = showClassTree(app, { hideSdk: true });

    // Every app/game false-positive guard name must remain visible
    for (const n of appNames) {
      assert.ok(
        handle.treeContainer.querySelector(`[data-folder-id="cls:${n}"]`),
        `${n} must NOT be hidden as an SDK`,
      );
    }
    // Low-confidence cluster-only app prefix (12 MYAP* classes) must remain visible
    assert.ok(
      handle.treeContainer.querySelector('[data-folder-id="cls:MYAPController0"]'),
      'Cluster-only app prefix MYAP* must NOT be hidden as an SDK',
    );
    // Real top-level SDKs must be hidden
    assert.equal(handle.treeContainer.querySelector('[data-folder-id="ns:boost"]'), null);
    assert.equal(handle.treeContainer.querySelector('[data-folder-id="cls:FIRApp"]'), null);
    assert.equal(handle.treeContainer.querySelector('[data-folder-id="cls:FBSDKCoreKit"]'), null);
    assert.equal(handle.treeContainer.querySelector('[data-folder-id="cls:GADBannerView"]'), null);

    assert.equal(handle.treeContainer.querySelector('[data-folder-id="cls:ADJActivityHandler"]'), null, 'real Adjust handler stays hidden');
    assert.equal(handle.treeContainer.querySelector('[data-folder-id="cls:ADJConfig"]'), null, 'real Adjust config stays hidden');

    // Expanding Game must keep leaf classes Game::Boost and Game::Character::Spine visible
    handle.treeContainer.querySelector('[data-folder-id="ns:Game"]').querySelector('.class-tree-folder-btn').click();
    assert.ok(
      handle.treeContainer.querySelector('[data-folder-id="cls:Game::Boost"]'),
      'Game::Boost leaf class must NOT be hidden by SDK_FOLDER_NAMES',
    );
    assert.ok(
      handle.treeContainer.querySelector('[data-folder-id="cls:Game::Character::Spine"]'),
      'Game::Character::Spine leaf class must NOT be hidden by SDK_FOLDER_NAMES',
    );

    assert.equal(dom.getInnerHtmlAssignments(), 0);
    handle.close();

    // Single-occurrence FBLobby / ALPlayer / ADJMatrix app classes must not be flagged as SDKs
    const singleNodes = new Map([
      ['root', {
        id: 'root', parentId: null, kind: 'root', label: 'Root', fullPath: '',
        source: 'objc', confidence: 'high', functionCount: 4,
        childFolderIds: ['cls:ALPlayer', 'cls:FBLobby', 'cls:ADJMatrix', 'cls:GADBannerView'],
        functionAddrs: [],
      }],
      ['cls:ALPlayer', {
        id: 'cls:ALPlayer', parentId: 'root', kind: 'class', label: 'ALPlayer', fullPath: 'ALPlayer',
        source: 'objc', confidence: 'high', functionCount: 1, childFolderIds: [], functionAddrs: [0x100710000n],
      }],
      ['cls:FBLobby', {
        id: 'cls:FBLobby', parentId: 'root', kind: 'class', label: 'FBLobby', fullPath: 'FBLobby',
        source: 'objc', confidence: 'high', functionCount: 1, childFolderIds: [], functionAddrs: [0x100710040n],
      }],
      ['cls:ADJMatrix', {
        id: 'cls:ADJMatrix', parentId: 'root', kind: 'class', label: 'ADJMatrix', fullPath: 'ADJMatrix',
        source: 'objc', confidence: 'high', functionCount: 1, childFolderIds: [], functionAddrs: [0x100710080n],
      }],
      ['cls:GADBannerView', {
        id: 'cls:GADBannerView', parentId: 'root', kind: 'class', label: 'GADBannerView', fullPath: 'GADBannerView',
        source: 'objc', confidence: 'high', functionCount: 1, childFolderIds: [], functionAddrs: [0x1007100c0n],
      }],
    ]);
    const singleTree = createFilterTestTree({
      nodes: singleNodes,
      getChildren(folderId, { offset = 0, limit = 100 } = {}) {
        const node = singleNodes.get(folderId);
        if (!node) return { folders: [], functions: [], totalFolders: 0, totalFunctions: 0, hasMore: false };
        const allFolders = node.childFolderIds.map((id) => singleNodes.get(id)).filter(Boolean);
        const slice = allFolders.slice(offset, offset + limit);
        return {
          folders: slice,
          functions: [],
          totalFolders: allFolders.length,
          totalFunctions: 0,
          hasMore: offset + slice.length < allFolders.length,
        };
      },
    });
    const singleHandle = showClassTree({ v6Workbench: { getVirtualTree: () => singleTree } }, { hideSdk: true });
    assert.ok(singleHandle.treeContainer.querySelector('[data-folder-id="cls:ALPlayer"]'), 'ALPlayer must NOT be hidden');
    assert.ok(singleHandle.treeContainer.querySelector('[data-folder-id="cls:FBLobby"]'), 'FBLobby must NOT be hidden');
    assert.ok(singleHandle.treeContainer.querySelector('[data-folder-id="cls:ADJMatrix"]'), 'ADJMatrix must NOT be hidden');
    assert.equal(singleHandle.treeContainer.querySelector('[data-folder-id="cls:GADBannerView"]'), null);
    assert.equal(dom.getInnerHtmlAssignments(), 0);
    singleHandle.close();
  });

  it('does not treat size: 0 as tiny and maps ret-only / const-ret tiny badge kinds', () => {
    const nodes = new Map([
      ['root', {
        id: 'root', parentId: null, kind: 'root', label: 'Root', fullPath: '',
        source: 'cxx-rtti', confidence: 'high', functionCount: 4,
        childFolderIds: ['cls:Game::ZeroCheck'],
        functionAddrs: [],
      }],
      ['cls:Game::ZeroCheck', {
        id: 'cls:Game::ZeroCheck', parentId: 'root', kind: 'class', label: 'ZeroCheck', fullPath: 'Game::ZeroCheck',
        source: 'cxx-rtti', confidence: 'high', functionCount: 4,
        childFolderIds: [],
        functionAddrs: [
          { addr: 0x100800000n, size: 0, source: 'cxx-rtti' },   // unknown size 0 -> NOT tiny
          { addr: 0x100800010n, size: 4, source: 'cxx-rtti' },   // ret-only via map
          { addr: 0x100800020n, size: 8, source: 'cxx-rtti' },   // const-ret via map
          { addr: 0x100800030n, size: 64, source: 'cxx-rtti' },  // normal
        ],
      }],
    ]);
    const tinyMap = new Map([
      [0x100800010n, { kind: 'ret-only', size: 4 }],
      [0x100800020n, { kind: 'const-ret', size: 8 }],
    ]);
    const tree = createFilterTestTree({
      nodes,
      getChildren(folderId, { offset = 0, limit = 100 } = {}) {
        const node = nodes.get(folderId);
        if (!node) return { folders: [], functions: [], totalFolders: 0, totalFunctions: 0, hasMore: false };
        const allFolders = node.childFolderIds.map((id) => nodes.get(id)).filter(Boolean);
        const allFuncs = node.functionAddrs;
        const combined = [
          ...allFolders.map((f) => ({ type: 'folder', value: f })),
          ...allFuncs.map((a) => ({ type: 'func', value: a })),
        ];
        const slice = combined.slice(offset, offset + limit);
        return {
          folders: slice.filter((x) => x.type === 'folder').map((x) => x.value),
          functions: slice.filter((x) => x.type === 'func').map((x) => x.value),
          totalFolders: allFolders.length,
          totalFunctions: allFuncs.length,
          hasMore: offset + slice.length < combined.length,
        };
      },
    });
    const app = { v6Workbench: { getVirtualTree: () => tree } };
    const handle = showClassTree(app, { tinyFunctions: tinyMap });

    handle.treeContainer.querySelector('[data-folder-id="cls:Game::ZeroCheck"]').querySelector('.class-tree-folder-btn').click();

    // Only the 2 real tiny functions get badges; size: 0 must not get a tiny badge
    const badges = handle.treeContainer.querySelectorAll('.class-tree-badge-tiny');
    assert.equal(badges.length, 2);
    assert.deepEqual(badges.map((b) => b.textContent), ['ret', 'const']);

    // Enable hide-tiny -> size: 0 and size: 64 must both remain visible
    handle.rootEl.querySelector('[data-filter="hide-tiny"]').click();
    handle.treeContainer.querySelector('[data-folder-id="cls:Game::ZeroCheck"]').querySelector('.class-tree-folder-btn').click();
    const visibleFuncs = handle.treeContainer.querySelectorAll('.class-tree-func-item');
    assert.equal(visibleFuncs.length, 2);

    assert.equal(dom.getInnerHtmlAssignments(), 0);
    handle.close();
  });

  it('auto-advances pagination when page 1 is completely filtered out and oversamples filtered search', () => {
    const sdkIds = Array.from({ length: 6 }, (_, i) => `cls:GADAd${i}`);
    const nodes = new Map([
      ['root', {
        id: 'root', parentId: null, kind: 'root', label: 'Root', fullPath: '',
        source: 'objc', confidence: 'high', functionCount: 8,
        childFolderIds: [...sdkIds, 'cls:AppHero', 'cls:AppEnemy'],
        functionAddrs: [],
      }],
      ['cls:AppHero', {
        id: 'cls:AppHero', parentId: 'root', kind: 'class', label: 'AppHero', fullPath: 'AppHero',
        source: 'cxx-rtti', confidence: 'high', functionCount: 1,
        childFolderIds: [], functionAddrs: [0x100900000n],
      }],
      ['cls:AppEnemy', {
        id: 'cls:AppEnemy', parentId: 'root', kind: 'class', label: 'AppEnemy', fullPath: 'AppEnemy',
        source: 'cxx-rtti', confidence: 'high', functionCount: 1,
        childFolderIds: [], functionAddrs: [0x100900100n],
      }],
    ]);
    for (let i = 0; i < sdkIds.length; i++) {
      const label = `GADAd${i}`;
      nodes.set(sdkIds[i], {
        id: sdkIds[i], parentId: 'root', kind: 'class', label, fullPath: label,
        source: 'objc', confidence: 'high', functionCount: 1,
        childFolderIds: [], functionAddrs: [0x100910000n + BigInt(i * 16)],
      });
    }

    const searchLimitsSeen = [];
    const tree = createFilterTestTree({
      nodes,
      getChildren(folderId, { offset = 0, limit = 3 } = {}) {
        const node = nodes.get(folderId);
        if (!node) return { folders: [], functions: [], totalFolders: 0, totalFunctions: 0, hasMore: false };
        const allFolders = node.childFolderIds.map((id) => nodes.get(id)).filter(Boolean);
        const slice = allFolders.slice(offset, offset + limit);
        return {
          folders: slice,
          functions: [],
          totalFolders: allFolders.length,
          totalFunctions: 0,
          hasMore: offset + slice.length < allFolders.length,
        };
      },
      search(_q, { limit = 50 } = {}) {
        searchLimitsSeen.push(limit);
        const allMatches = [
          ...sdkIds.map((id, i) => ({ kind: 'folder', nodeId: id, label: `GADAd${i}`, fullPath: `GADAd${i}`, confidence: 'high' })),
          { kind: 'folder', nodeId: 'cls:AppHero', label: 'AppHero', fullPath: 'AppHero', confidence: 'high' },
          { kind: 'folder', nodeId: 'cls:AppEnemy', label: 'AppEnemy', fullPath: 'AppEnemy', confidence: 'high' },
        ];
        return { matches: allMatches.slice(0, limit) };
      },
    });

    const app = { v6Workbench: { getVirtualTree: () => tree } };
    // pageSize=3 means pages 1 & 2 are all GADAd* (6 SDK items), page 3 has AppHero & AppEnemy
    const handle = showClassTree(app, { hideSdk: true, pageSize: 3, searchLimit: 2 });

    const visibleFolders = handle.treeContainer.querySelectorAll('.class-tree-folder-item');
    assert.equal(visibleFolders.length, 2, 'Auto-advance must skip all-filtered pages and show AppHero & AppEnemy');
    assert.ok(handle.treeContainer.querySelector('[data-folder-id="cls:AppHero"]'));
    assert.ok(handle.treeContainer.querySelector('[data-folder-id="cls:AppEnemy"]'));

    // Search with hideSdk ON and searchLimit=2 should oversample with limit=8 (2*4) and find AppHero & AppEnemy
    handle.searchInput.value = 'a';
    handle.searchInput.dispatchEvent({ type: 'keydown', key: 'Enter' });
    assert.equal(searchLimitsSeen[0], 8, 'Filtered search must oversample by 4x');
    const hits = handle.rootEl.querySelectorAll('.class-tree-search-hit');
    assert.equal(hits.length, 2);

    assert.equal(dom.getInnerHtmlAssignments(), 0);
    handle.close();
  });

  it('end-to-end integration: real buildVirtualFolderTree() + classifyTinyFunctions() -> showClassTree() (SDK hiding, tiny badges/hiding, VA-locality badges)', () => {
    // Real BigInt addresses in a contiguous ARM64 __text buffer
    const textVa = 0x100001000n;
    const playerNormalL = 0x100001000n;  // size 64, Game::Player (left anchor)
    const playerTinyRet = 0x100001040n;  // size 4,  ARM64 `ret` -> ret-only
    const playerTinyConst = 0x100001044n; // size 8, ARM64 `mov w0, #1; ret` -> const-ret
    const playerVaSandwiched = 0x100001050n; // size 64, unclassified -> VA-locality sandwich in Game::Player
    const playerNormalR = 0x100001090n;  // size 64, Game::Player (right anchor)
    const boostFn = 0x100001200n;        // size 64, Game::Boost (leaf name must NOT trigger SDK filter)

    const cocosFn = 0x100002000n;        // cocos2d::Sprite (C++ SDK)
    const abslFn = 0x100002100n;         // absl::Status (C++ SDK)

    // ObjC SDK 3-class prefix clusters + single-occurrence app classes
    const gad1 = 0x100003000n;
    const gad2 = 0x100003040n;
    const gad3 = 0x100003080n;
    const uads1 = 0x100003100n;
    const uads2 = 0x100003140n;
    const uads3 = 0x100003180n;
    const appDelFn = 0x100003200n;
    const alPlayerFn = 0x100003240n;
    const fbLobbyFn = 0x100003280n;
    const adjMatrixFn = 0x1000032c0n;

    // Build real ARM64 code buffer for classifyTinyFunctions()
    const codeBytes = new Uint8Array(0x300);
    const dv = new DataView(codeBytes.buffer);
    // 0x100001040: `ret` (0xd65f03c0)
    dv.setUint32(Number(playerTinyRet - textVa), 0xd65f03c0, true);
    // 0x100001044: `mov w0, #1` (0x52800020) + `ret` (0xd65f03c0)
    dv.setUint32(Number(playerTinyConst - textVa), 0x52800020, true);
    dv.setUint32(Number(playerTinyConst - textVa) + 4, 0xd65f03c0, true);

    const funcRecords = [
      { addr: playerNormalL, size: 64 },
      { addr: playerTinyRet, size: 4 },
      { addr: playerTinyConst, size: 8 },
      { addr: playerVaSandwiched, size: 64 },
      { addr: playerNormalR, size: 64 },
      { addr: boostFn, size: 64 },
      { addr: cocosFn, size: 64 },
      { addr: abslFn, size: 64 },
      { addr: gad1, size: 64 },
      { addr: gad2, size: 64 },
      { addr: gad3, size: 64 },
      { addr: uads1, size: 64 },
      { addr: uads2, size: 64 },
      { addr: uads3, size: 64 },
      { addr: appDelFn, size: 64 },
      { addr: alPlayerFn, size: 64 },
      { addr: fbLobbyFn, size: 64 },
      { addr: adjMatrixFn, size: 64 },
    ];

    const unifiedMetadata = {
      methodsByFn: new Map([
        [playerNormalL, { fnVa: playerNormalL, className: 'Game::Player', language: 'cpp' }],
        [playerTinyRet, { fnVa: playerTinyRet, className: 'Game::Player', language: 'cpp' }],
        [playerTinyConst, { fnVa: playerTinyConst, className: 'Game::Player', language: 'cpp' }],
        [playerNormalR, { fnVa: playerNormalR, className: 'Game::Player', language: 'cpp' }],
        [boostFn, { fnVa: boostFn, className: 'Game::Boost', language: 'cpp' }],
        [cocosFn, { fnVa: cocosFn, className: 'cocos2d::Sprite', language: 'cpp' }],
        [abslFn, { fnVa: abslFn, className: 'absl::Status', language: 'cpp' }],
        [gad1, { fnVa: gad1, className: 'GADBannerView', language: 'objc' }],
        [gad2, { fnVa: gad2, className: 'GADRequest', language: 'objc' }],
        [gad3, { fnVa: gad3, className: 'GADResponseInfo', language: 'objc' }],
        [uads1, { fnVa: uads1, className: 'UADSWebView', language: 'objc' }],
        [uads2, { fnVa: uads2, className: 'UADSLoadModule', language: 'objc' }],
        [uads3, { fnVa: uads3, className: 'UADSShowModule', language: 'objc' }],
        [appDelFn, { fnVa: appDelFn, className: 'AppDelegate', language: 'objc' }],
        [alPlayerFn, { fnVa: alPlayerFn, className: 'ALPlayer', language: 'objc' }],
        [fbLobbyFn, { fnVa: fbLobbyFn, className: 'FBLobby', language: 'objc' }],
        [adjMatrixFn, { fnVa: adjMatrixFn, className: 'ADJMatrix', language: 'objc' }],
      ]),
    };

    const tree = buildVirtualFolderTree({
      unifiedMetadata,
      functions: funcRecords.map((f) => f.addr),
    });
    const tinyFunctions = classifyTinyFunctions({
      functions: funcRecords,
      codeBytes,
      textVa,
      arch: 'arm64',
    });

    // Verify real production outputs before mounting UI
    assert.equal(tree.getFunctionSource(playerVaSandwiched), 'va-locality-class');
    assert.equal(tree.stats.vaLocalityClassCount, 1);
    assert.equal(tinyFunctions.byAddress.get(playerTinyRet)?.kind, 'ret-only');
    assert.equal(tinyFunctions.byAddress.get(playerTinyConst)?.kind, 'const-ret');

    // 1. Japanese locale check
    const app = { v6Workbench: { getVirtualTree: () => tree } };
    const handle = showClassTree(app, { tree, tinyFunctions });

    // Filter bar has .class-tree-filter-row
    assert.ok(handle.rootEl.querySelector('.class-tree-filter-row'));

    // Expand Game -> Player with filters OFF
    handle.treeContainer.querySelector('[data-folder-id="Game"]').querySelector('.class-tree-folder-btn').click();
    handle.treeContainer.querySelector('[data-folder-id="Game/Player"]').querySelector('.class-tree-folder-btn').click();

    assert.equal(handle.treeContainer.querySelectorAll('.class-tree-func-item').length, 5);
    const tinyBadges = handle.treeContainer.querySelectorAll('.class-tree-badge-tiny');
    assert.deepEqual(tinyBadges.map((b) => b.textContent), ['ret', 'const']);

    const vaBadgesJa = handle.treeContainer.querySelectorAll('.class-tree-badge-va-locality');
    assert.equal(vaBadgesJa.length, 1);
    assert.equal(vaBadgesJa[0].textContent, '隣接推定');
    assert.equal(vaBadgesJa[0].getAttribute('data-va-locality'), 'va-locality-class');

    // Enable hide-tiny -> 2 tiny stubs hidden, 3 real functions remain (including VA-locality function)
    handle.rootEl.querySelector('[data-filter="hide-tiny"]').click();
    handle.treeContainer.querySelector('[data-folder-id="Game"]').querySelector('.class-tree-folder-btn').click();
    handle.treeContainer.querySelector('[data-folder-id="Game/Player"]').querySelector('.class-tree-folder-btn').click();
    assert.equal(handle.treeContainer.querySelectorAll('.class-tree-func-item').length, 3);
    assert.equal(handle.treeContainer.querySelectorAll('.class-tree-badge-tiny').length, 0);
    assert.equal(handle.treeContainer.querySelectorAll('.class-tree-badge-va-locality').length, 1);

    // Enable hide-sdk -> cocos2d & absl hidden at root; Game & ObjC remain
    handle.rootEl.querySelector('[data-filter="hide-sdk"]').click();
    assert.equal(handle.treeContainer.querySelector('[data-folder-id="cocos2d"]'), null);
    assert.equal(handle.treeContainer.querySelector('[data-folder-id="absl"]'), null);
    assert.ok(handle.treeContainer.querySelector('[data-folder-id="Game"]'));
    assert.ok(handle.treeContainer.querySelector('[data-folder-id="ObjC"]'));

    // Expand Game -> Game::Boost must NOT be hidden as SDK
    handle.treeContainer.querySelector('[data-folder-id="Game"]').querySelector('.class-tree-folder-btn').click();
    assert.ok(handle.treeContainer.querySelector('[data-folder-id="Game/Boost"]'));

    // Expand ObjC -> GAD* & UADS* 3-class clusters hidden; AppDelegate, ALPlayer, FBLobby, ADJMatrix visible
    handle.treeContainer.querySelector('[data-folder-id="ObjC"]').querySelector('.class-tree-folder-btn').click();
    assert.equal(handle.treeContainer.querySelector('[data-folder-id="ObjC/GADBannerView"]'), null);
    assert.equal(handle.treeContainer.querySelector('[data-folder-id="ObjC/GADRequest"]'), null);
    assert.equal(handle.treeContainer.querySelector('[data-folder-id="ObjC/GADResponseInfo"]'), null);
    assert.equal(handle.treeContainer.querySelector('[data-folder-id="ObjC/UADSWebView"]'), null);
    assert.equal(handle.treeContainer.querySelector('[data-folder-id="ObjC/UADSLoadModule"]'), null);
    assert.equal(handle.treeContainer.querySelector('[data-folder-id="ObjC/UADSShowModule"]'), null);
    assert.ok(handle.treeContainer.querySelector('[data-folder-id="ObjC/AppDelegate"]'));
    assert.ok(handle.treeContainer.querySelector('[data-folder-id="ObjC/ALPlayer"]'));
    assert.ok(handle.treeContainer.querySelector('[data-folder-id="ObjC/FBLobby"]'));
    assert.ok(handle.treeContainer.querySelector('[data-folder-id="ObjC/ADJMatrix"]'));

    handle.close();

    // 2. English locale check for 'nearby' VA-locality badge on real tree
    setLang('en');
    dom.docEl.lang = 'en';
    const handleEn = showClassTree(app, { tree, tinyFunctions });
    handleEn.treeContainer.querySelector('[data-folder-id="Game"]').querySelector('.class-tree-folder-btn').click();
    handleEn.treeContainer.querySelector('[data-folder-id="Game/Player"]').querySelector('.class-tree-folder-btn').click();
    const vaBadgesEn = handleEn.treeContainer.querySelectorAll('.class-tree-badge-va-locality');
    assert.equal(vaBadgesEn.length, 1);
    assert.equal(vaBadgesEn[0].textContent, 'nearby');

    assert.equal(dom.getInnerHtmlAssignments(), 0);
    handleEn.close();
  });
});
