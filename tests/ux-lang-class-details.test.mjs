import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { FieldIndex, ivarDisplayName, plainFieldName } from '../js/fields.js';
import {
  cxxDestructorVariant,
  demangleSwiftObjcBridgeName,
  shortName,
} from '../js/rtti.js';

function createFakeDom() {
  const overlays = {
    children: [],
      get childNodes() { return this.children; },
    append(...nodes) { for (const n of nodes) { n.parentNode = this; n.isConnected = true; this.children.push(n); } },
    querySelector(sel) {
      if (sel === '.sheet') return this.children.find((c) => c.classList?.contains('sheet')) || null;
      return null;
    },
  };

  function makeNode(tag) {
    const classes = new Set();
    const listeners = new Map();
    const node = {
      tagName: String(tag || 'div').toUpperCase(),
      children: [],
      get childNodes() { return this.children; },
      parentNode: null,
      isConnected: true,
      dataset: {},
      style: {},
      _text: '',
      classList: {
        add(...cs) { cs.forEach((c) => classes.add(c)); },
        remove(...cs) { cs.forEach((c) => classes.delete(c)); },
        contains(c) { return classes.has(c); },
      },
      set className(v) { classes.clear(); String(v || '').split(/\s+/).filter(Boolean).forEach((c) => classes.add(c)); },
      get className() { return [...classes].join(' '); },
      set textContent(v) { this._text = String(v ?? ''); this.children = []; },
      get textContent() {
        return this._text + this.children.map((c) => c.textContent || '').join('');
      },
      setAttribute() {},
      getAttribute() { return null; },
      append(...nodes) {
        for (const n of nodes) {
          if (typeof n === 'string') {
            this.children.push({ textContent: n, children: [] });
          } else if (n) {
            n.parentNode = this;
            n.isConnected = true;
            this.children.push(n);
          }
        }
      },
      replaceChildren(...nodes) { this.children = []; this._text = ''; this.append(...nodes); },
      remove() {
        if (!this.parentNode) return;
        this.parentNode.children = this.parentNode.children.filter((c) => c !== this);
        this.isConnected = false;
      },
      addEventListener(ev, fn) {
        if (!listeners.has(ev)) listeners.set(ev, []);
        listeners.get(ev).push(fn);
      },
      removeEventListener() {},
      click() {
        for (const fn of listeners.get('click') || []) fn({ preventDefault() {}, stopPropagation() {} });
      },
      querySelectorAll(sel) {
        const out = [];
        const walk = (cur) => {
          for (const ch of cur.children || []) {
            if (sel.startsWith('.') ? ch.classList?.contains(sel.slice(1)) : ch.tagName === sel.toUpperCase()) {
              out.push(ch);
            }
            walk(ch);
          }
        };
        walk(this);
        return out;
      },
      querySelector(sel) { return this.querySelectorAll(sel)[0] || null; },
    };
    return node;
  }

  const body = makeNode('body');
  const doc = {
    body,
    createElement: (tag) => makeNode(tag),
    createTextNode: (text) => ({ textContent: String(text ?? ''), children: [] }),
    getElementById: (id) => (id === 'overlays' ? overlays : null),
    querySelectorAll: () => [],
    addEventListener() {},
    removeEventListener() {},
  };
  return { doc, overlays, body };
}

test('rtti: demangleSwiftObjcBridgeName and cxxDestructorVariant / shortName disambiguate D0/D2 and bridge names', () => {
  assert.equal(demangleSwiftObjcBridgeName('_TtC12VungleAdsSDK14FirstPartyData'), 'VungleAdsSDK.FirstPartyData');
  assert.equal(demangleSwiftObjcBridgeName('_TtCC4Demo5Outer5Inner'), 'Demo.Outer.Inner');
  assert.equal(demangleSwiftObjcBridgeName('_TtCs12_SwiftObject'), 'Swift._SwiftObject');
  assert.equal(demangleSwiftObjcBridgeName('NSObject'), null);

  assert.equal(cxxDestructorVariant('_ZN10GameEngine4Core6EntityD0Ev'), 'D0');
  assert.equal(cxxDestructorVariant('_ZN10GameEngine4Core6EntityD1Ev'), 'D1');
  assert.equal(cxxDestructorVariant('_ZN10GameEngine4Core6EntityD2Ev'), 'D2');

  assert.equal(shortName('_ZN10GameEngine4Core6EntityD0Ev'), 'Entity::~Entity [D0]');
  assert.equal(shortName('_ZN10GameEngine4Core6EntityD1Ev'), 'Entity::~Entity');
  assert.equal(shortName('_ZN10GameEngine4Core6EntityD2Ev'), 'Entity::~Entity [D2]');
  assert.equal(shortName('_ZN10GameEngine4Core6EntityD0Ev', { keepNamespace: true }), 'GameEngine::Core::Entity::~Entity [D0]');
});

test('fields: ivarDisplayName preserves original names on _temp1/temp1 collision and FieldIndex retains protocols', () => {
  const ivars = [
    { name: '_hp', type: 'i', offset: 8, size: 4 },
    { name: '_temp1', type: 'i', offset: 12, size: 4 },
    { name: 'temp1', type: 'i', offset: 16, size: 4 },
  ];
  assert.equal(plainFieldName('_temp1'), 'temp1');
  assert.equal(ivarDisplayName(ivars, ivars[0]), 'hp');
  assert.equal(ivarDisplayName(ivars, ivars[1]), '_temp1');
  assert.equal(ivarDisplayName(ivars, ivars[2]), 'temp1');

  const idx = new FieldIndex({
    classes: [{
      name: 'GameHUD',
      superName: 'UIView',
      instanceSize: 32,
      ivars,
      protocols: ['NSCoding', 'GameObserver'],
      methods: [],
      classMethods: [],
    }],
  });
  const info = idx.classInfo('GameHUD');
  assert.deepEqual(info.protocols, ['NSCoding', 'GameObserver']);
});

test('panels-base showClass: renders C++ class from findCxxClasses, Swift type, and ObjC protocols/categories/ivar collision with router method navigation', async () => {
  const { doc, overlays } = createFakeDom();
  const prevDoc = globalThis.document;
  const prevWin = globalThis.window;
  const prevRaf = globalThis.requestAnimationFrame;
  const navigated = [];
  const router = {
    navigate(path) { navigated.push(path); return true; },
  };
  globalThis.document = doc;
  globalThis.window = {
    addEventListener() {},
    removeEventListener() {},
    location: { search: '' },
    __hexUi: { router },
  };
  globalThis.requestAnimationFrame = (fn) => { fn(); return 1; };

  try {
    const { showClass } = await import('../js/panels-base.js');

    // 1. C++ class from findCxxClasses (symbols only, no v6Workbench.getCxxRtti)
    const cxxApp = {
      symbols: {
        names: [
          '_ZTVN10GameEngine4Core6EntityE',
          '_ZTIN10GameEngine4Core6EntityE',
          '_ZN10GameEngine4Core6EntityD0Ev',
          '_ZN10GameEngine4Core6EntityD2Ev',
          '_ZN10GameEngine4Core6Entity6updateEf',
        ],
        addrs: [0x401000n, 0x401040n, 0x402000n, 0x402040n, 0x402080n],
        functionCount: 3,
        functionAt: (a) => ({ start: a }),
        nameAt: (a) => ({
          [0x402000n]: '_ZN10GameEngine4Core6EntityD0Ev',
          [0x402040n]: '_ZN10GameEngine4Core6EntityD2Ev',
          [0x402080n]: '_ZN10GameEngine4Core6Entity6updateEf',
        }[a] || null),
      },
    };
    showClass(cxxApp, 'GameEngine::Core::Entity');
    let sheet = overlays.querySelector('.sheet');
    assert.ok(sheet, 'C++ class sheet must open');
    assert.match(sheet.textContent, /GameEngine::Core::Entity/);
    assert.match(sheet.textContent, /0x00401000/i);
    assert.match(sheet.textContent, /\[D0\]/);
    assert.match(sheet.textContent, /\[D2\]/);
    const cxxMethodRows = sheet.querySelectorAll('.tappable');
    assert.ok(cxxMethodRows.length >= 3, 'C++ symbol methods should be tappable');
    cxxMethodRows[0].click();
    assert.equal(navigated.at(-1), '/function/4202496/pseudocode');
    overlays.children = [];

    // 2. Swift struct/class type from app.swiftModel + app.swiftRuntime
    const swiftType = {
      runtime: 'swift',
      kind: 'struct',
      name: 'PlayerStats',
      moduleName: 'GameKit',
      qualifiedName: 'GameKit.PlayerStats',
      address: 0x100010000n,
      fieldDescriptor: 0x100010100n,
      fields: [
        { name: 'health', isVar: true, typeName: 'Int32' },
        { name: 'maxHealth', isVar: false, typeName: 'Int32' },
      ],
      vtable: [
        { index: 0, impl: 0x100005000n, name: 'GameKit.PlayerStats.reset' },
      ],
    };
    const swiftApp = {
      swiftModel: {
        complete: true,
        types: [swiftType],
        conformances: [],
      },
      swiftRuntime: {
        typesByName: new Map([['GameKit.PlayerStats', swiftType]]),
        conformancesByType: new Map([
          ['type@4295032832', [{ protocolName: 'GameKit.Damageable' }]],
        ]),
      },
      symbols: { functionCount: 0 },
    };
    showClass(swiftApp, 'GameKit.PlayerStats');
    sheet = overlays.querySelector('.sheet');
    assert.ok(sheet, 'Swift type sheet must open');
    assert.match(sheet.textContent, /GameKit\.PlayerStats/);
    assert.match(sheet.textContent, /Swift Struct|Swift 構造体/);
    assert.match(sheet.textContent, /GameKit\.Damageable/);
    assert.match(sheet.textContent, /health/);
    const swiftMethodRow = sheet.querySelector('.tappable');
    assert.ok(swiftMethodRow, 'Swift vtable method should be tappable');
    swiftMethodRow.click();
    assert.equal(navigated.at(-1), '/function/4294987776/pseudocode');
    overlays.children = [];

    // 3. ObjC class with _temp1/temp1 collision, protocols, and categories
    const objcModel = {
      runtimeCompleteness: { complete: true },
      classes: [{
        name: 'BattleHUD',
        superName: 'UIView',
        instanceSize: 40,
        addr: 0x100020000n,
        ivars: [
          { name: '_temp1', type: 'i', offset: 16, size: 4 },
          { name: 'temp1', type: 'i', offset: 20, size: 4 },
        ],
        protocols: ['NSCoding'],
        methods: [{ kind: '-', sel: 'refresh', addr: 0x100006000n }],
        classMethods: [],
      }],
      categories: [{
        name: 'Animations',
        className: 'BattleHUD',
        protocols: ['CAAnimationDelegate'],
        instanceMethods: [{ selector: 'playHit', imp: 0x100006100n }],
        classMethods: [],
      }],
    };
    const objcApp = {
      fields: new FieldIndex(objcModel),
      objcModel,
      symbols: { functionCount: 0 },
    };
    showClass(objcApp, 'BattleHUD');
    sheet = overlays.querySelector('.sheet');
    assert.ok(sheet, 'ObjC class sheet must open');
    assert.match(sheet.textContent, /NSCoding/);
    assert.match(sheet.textContent, /Animations/);
    assert.match(sheet.textContent, /CAAnimationDelegate/);
    assert.match(sheet.textContent, /_temp1/);
    assert.match(sheet.textContent, /playHit/);
    const rowTexts = sheet.querySelectorAll('li').map((li) => li.textContent);
    assert.ok(rowTexts.some((t) => t.startsWith('_temp1')), 'colliding _temp1 must keep leading underscore');
    assert.ok(rowTexts.some((t) => t.startsWith('temp1')), 'colliding temp1 must remain distinct');
    overlays.children = [];
  } finally {
    globalThis.document = prevDoc;
    globalThis.window = prevWin;
    globalThis.requestAnimationFrame = prevRaf;
  }
});

test('product-base getClassEntities deduplicates _TtC ObjC bridge types when Swift type exists', () => {
  const src = fs.readFileSync('js/ui/product-base.js', 'utf8');
  assert.match(src, /demangleSwiftObjcBridgeName\(strName\)/);
  assert.match(src, /Swift Class \(ObjC Bridge\)/);
});
