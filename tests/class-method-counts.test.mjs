import test from 'node:test';
import assert from 'node:assert/strict';

/*
 * REG-CLASS-METHOD-COUNT / REG-FUNCTION-COUNT-LABEL. Found in
 * tests/.real-fixtures/bainary-test: the class list and the class page counted
 * the methods of one class differently, the class tree counted vtable
 * descriptors as functions (178,687 instead of 174,698), and two lists of a
 * part of the functions showed their length without saying what was left out.
 */

function dom() {
  const make = (tag) => {
    const classes = new Set();
    const listeners = new Map();
    const node = {
      tagName:String(tag).toUpperCase(), children:[], isConnected:true, dataset:{}, style:{ setProperty() {} }, _text:'', value:'', attributes:new Map(),
      get childNodes() { return this.children; },
      get firstChild() { return this.children[0] || null; },
      classList:{
        add:(...c) => c.forEach((x) => classes.add(x)), remove:(...c) => c.forEach((x) => classes.delete(x)),
        contains:(c) => classes.has(c), toggle(c, on = !classes.has(c)) { if (on) classes.add(c); else classes.delete(c); return on; },
      },
      get className() { return [...classes].join(' '); },
      set className(v) { classes.clear(); String(v || '').split(/\s+/).filter(Boolean).forEach((c) => classes.add(c)); },
      get textContent() { return this._text + this.children.map((c) => c.textContent || '').join(''); },
      set textContent(v) { this._text = String(v ?? ''); this.children = []; },
      setAttribute(k, v) { this.attributes.set(k, String(v)); }, getAttribute(k) { return this.attributes.get(k) ?? null; }, removeAttribute(k) { this.attributes.delete(k); },
      append(...nodes) { for (const n of nodes) { if (n == null) continue; const c = typeof n === 'string' ? { textContent:n, children:[] } : n; c.parentNode = this; this.children.push(c); } },
      replaceChildren(...nodes) { this.children = []; this._text = ''; this.append(...nodes); },
      remove() { if (this.parentNode) this.parentNode.children = this.parentNode.children.filter((c) => c !== this); },
      addEventListener(type, fn) { listeners.set(type, [...(listeners.get(type) || []), fn]); }, removeEventListener() {},
      click() { for (const fn of listeners.get('click') || []) fn({ preventDefault() {}, stopPropagation() {} }); },
      querySelectorAll(sel) {
        const out = [];
        const walk = (cur) => { for (const c of cur.children || []) { if (sel.startsWith('.') ? c.classList?.contains(sel.slice(1)) : c.tagName === sel.toUpperCase()) out.push(c); walk(c); } };
        walk(this); return out;
      },
      querySelector(sel) { return this.querySelectorAll(sel)[0] || null; },
      focus() {}, closest() { return null; },
    };
    return node;
  };
  const overlays = make('div');
  const body = make('body');
  return { overlays, document:{ body, documentElement:make('html'), createElement:make, createElementNS:(_ns, tag) => make(tag),
    createTextNode:(text) => ({ textContent:String(text), children:[] }), createDocumentFragment:() => make('fragment'),
    getElementById:(id) => (id === 'overlays' ? overlays : null), querySelector:() => null, querySelectorAll:() => [], addEventListener() {}, removeEventListener() {} } };
}

const { document, overlays } = dom();
globalThis.document = document;
globalThis.window = { addEventListener() {}, removeEventListener() {}, location:{ search:'' }, matchMedia:() => ({ matches:false, addEventListener() {} }) };
globalThis.requestAnimationFrame = (fn) => { fn(); return 1; };
globalThis.localStorage ??= { getItem:() => null, setItem() {}, removeItem() {} };

const { setLang } = await import('../js/i18n.js');
setLang('ja');
const { showClass, showFunctions } = await import('../js/panels-base.js');
const { classItems } = await import('../js/ui/product-base.js');
const { normalizeUnifiedMetadata } = await import('../js/analysis/apple/unified-metadata-normalizer.js');
const { getCanonicalCounts } = await import('../js/ui/canonical-counts.js');
const { FieldIndex } = await import('../js/fields.js');

const store = (values = {}) => ({ get:(key) => values[key] ?? null });
const digits = (text) => Number(/([\d,]+)/.exec(text)[1].replaceAll(',', ''));
/** The number of a class in the list, and the number at the head of its methods in the page. */
function bothCounts(app, name, kind) {
  overlays.replaceChildren();
  const row = classItems(app, name).find((item) => item.name === name && item.kind === kind);
  const listed = digits(/[\d,]+ メソッド|仮想関数 [\d,]+/.exec(row.meta)[0]);
  showClass(app, row.name, row.kind);
  const title = overlays.querySelectorAll('.sec-title').map((n) => n.textContent).find((t) => /^(?:メソッド|仮想関数|このクラスのメソッド)/.test(t));
  return { listed, shown:digits(/（[\d,]+/.exec(title)[0]), sheet:overlays };
}

// The slots of IronSource.ISNConfigurationsManager: 0-8 without code, 10 and 12 share theirs.
const code = [null, null, null, null, null, null, null, null, null, 0x1010134a8n, 0x1010137acn, 0x1010137d4n, 0x1010137acn, 0x101013978n, 0x101013ac0n];
const vtable = code.map((impl, index) => ({ index, address:0x10219de54n + BigInt(index * 8), impl }));

test('a Swift class has as many methods in its page as in the list', () => {
  const type = { kind:'class', name:'ISNConfigurationsManager', qualifiedName:'IronSource.ISNConfigurationsManager', vtable };
  const app = { store:store(), swiftModel:{ types:[type] }, symbols:null };
  const { listed, shown, sheet } = bothCounts(app, 'IronSource.ISNConfigurationsManager', 'swift');
  assert.equal(listed, 15);
  assert.equal(shown, 15);
  assert.match(sheet.textContent, /このうち 9 件は、処理のコードがファイルから読み取れませんでした/);
  assert.doesNotMatch(sheet.textContent, /10219DE54/i, 'the descriptor of a slot is not its code');
});

test('methods known only through the Objective-C side are in both numbers', () => {
  const type = { kind:'class', name:'VungleBanner', qualifiedName:'VungleAdsSDK.VungleBanner', vtable:vtable.slice(9, 12) };
  const fields = new FieldIndex({ classes:[{ name:'_TtC12VungleAdsSDK12VungleBanner', superName:'NSObject', ivars:[],
    methods:[{ kind:'-', sel:'load', addr:0x1010134a8n }, { kind:'-', sel:'isEqual:', addr:0x101020000n }], classMethods:[{ kind:'+', sel:'shared', addr:0x101020010n }] }] });
  const app = { store:store(), fields, swiftModel:{ types:[type] }, symbols:null };
  // Three slots, plus isEqual: and shared; load is the code of slot 9.
  const { listed, shown } = bothCounts(app, 'VungleAdsSDK.VungleBanner', 'swift');
  assert.deepEqual([listed, shown], [5, 5]);
});

test('a C++ class with more slots than one page, and a pure virtual one, keeps its count', () => {
  const methods = Array.from({ length:167 }, (_v, slotIndex) => slotIndex === 3
    ? { fnVa:null, slotIndex, isPureVirtualBind:true } : { fnVa:0x100004000n + BigInt(slotIndex * 16), slotIndex });
  const cls = { className:'LayerSpriteInformation', methodCount:167, methods, vtableVas:[{ va:0x1022d68c0n }] };
  const app = { store:store(), symbols:null, v6Workbench:{ getCxxRtti:() => ({ classes:[cls] }) } };
  const { listed, shown, sheet } = bothCounts(app, 'LayerSpriteInformation', 'cxx');
  assert.deepEqual([listed, shown], [167, 167]);
  assert.match(sheet.textContent, /純粋仮想/);
  const rows = () => sheet.querySelectorAll('li').filter((li) => /vslot\[/.test(li.textContent)).length;
  assert.equal(rows(), 80);
  for (let more; (more = sheet.querySelectorAll('.tappable').find((n) => /続きを表示/.test(n.textContent)));) more.click();
  assert.equal(rows(), 167, 'every counted slot can be reached');
});

test('class metadata names code, never the vtable descriptors, as functions', () => {
  const unified = normalizeUnifiedMetadata({ swiftModel:{ vtables:[{ typeName:'AbTestMapFile', methods:vtable }], types:[] } });
  const starts = unified.classes.find((c) => c.className === 'AbTestMapFile').methods.map((m) => m.fnVa);
  assert.deepEqual([...new Set(starts)].sort(), [...new Set(code.filter((v) => v != null))].sort());
});

test('a list of one section says which part of the functions it holds', () => {
  overlays.replaceChildren();
  const region = { name:'__TEXT,__text', vmAddr:0x1000n, size:0x1000n };
  const symbols = { functionCount:174_698, guessed:true, functionCountIn:() => 153_492,
    functionList:() => [{ name:'sub_1000', addr:0x1000n, size:4n }, { name:'sub_1004', addr:0x1004n, size:4n }] };
  showFunctions({ store:store({ currentRegion:region }), symbols, backend:{} });
  assert.match(overlays.textContent, /「__TEXT,__text」の関数 153,492 個（先頭 2 個を表示）/);
});

test('the canonical total says how many of its functions are stubs', () => {
  const regions = [{ name:'__TEXT,__text', exec:true, n:153_492 }, { name:'__TEXT,__stubs', exec:true, n:1_768 }, { name:'__TEXT,__objc_stubs', exec:true, n:19_438 }];
  const { functions } = getCanonicalCounts({ store:store({ regions }), symbols:{ functionCount:174_698, functionCountIn:(r) => r.n } });
  assert.equal(functions.discovered, 174_698);
  assert.equal(functions.stubs, 21_206);
});
