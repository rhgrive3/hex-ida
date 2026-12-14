import test from 'node:test';
import assert from 'node:assert/strict';
import { showSearch, unifiedSearch } from '../js/ui/panels/search.js';
import { t } from '../js/i18n.js';

function installFakeDom() {
  class FakeClassList {
    constructor(el) { this._el = el; this._set = new Set(); }
    add(...names) { for (const n of names) if (n) this._set.add(n); this._sync(); }
    remove(...names) { for (const n of names) this._set.delete(n); this._sync(); }
    toggle(name, force) {
      if (force === undefined) { if (this._set.has(name)) this._set.delete(name); else this._set.add(name); }
      else if (force) this._set.add(name);
      else this._set.delete(name);
      this._sync();
    }
    contains(name) { return this._set.has(name); }
    _sync() { this._el._className = [...this._set].join(' '); }
    _setFromString(str) {
      this._set = new Set(String(str || '').split(/\s+/).filter(Boolean));
      this._sync();
    }
  }

  class FakeNode {
    constructor(tag) {
      this.tagName = String(tag || 'DIV').toUpperCase();
      this.id = '';
      this.children = [];
      this.parentNode = null;
      this.attributes = new Map();
      this.listeners = new Map();
      this.style = { setProperty() {} };
      this.dataset = {};
      this._className = '';
      this.classList = new FakeClassList(this);
      this._textContent = '';
      this.value = '';
      this.disabled = false;
      this.hidden = false;
      this.tabIndex = 0;
    }
    get childNodes() { return this.children; }
    get className() { return this._className; }
    set className(v) { this.classList._setFromString(v); }
    get isConnected() {
      let cur = this;
      while (cur) {
        if (cur === doc.body) return true;
        cur = cur.parentNode;
      }
      return false;
    }
    get textContent() {
      if (this.children.length === 0) return this._textContent;
      return this._textContent + this.children.map((c) => c.textContent).join('');
    }
    set textContent(v) {
      this._textContent = String(v ?? '');
      this.children = [];
    }
    append(...nodes) {
      for (const n of nodes) {
        if (n == null) continue;
        if (typeof n === 'string') {
          this._textContent += n;
        } else if (n.tagName === '#FRAGMENT') {
          for (const child of [...n.children]) this.append(child);
        } else {
          if (n.parentNode) n.remove();
          n.parentNode = this;
          this.children.push(n);
        }
      }
    }
    appendChild(n) { this.append(n); return n; }
    replaceChildren(...nodes) {
      for (const c of this.children) c.parentNode = null;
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
    setAttribute(k, v) {
      this.attributes.set(k, String(v));
      if (k === 'id') this.id = String(v);
    }
    getAttribute(k) { return this.attributes.get(k) ?? null; }
    addEventListener(type, fn) {
      if (!this.listeners.has(type)) this.listeners.set(type, []);
      this.listeners.get(type).push(fn);
    }
    removeEventListener(type, fn) {
      const list = this.listeners.get(type);
      if (!list) return;
      const i = list.indexOf(fn);
      if (i >= 0) list.splice(i, 1);
    }
    dispatchEvent(event) {
      const list = this.listeners.get(event.type) || [];
      for (const fn of [...list]) fn(event);
    }
    click() { this.dispatchEvent({ type: 'click', target: this, preventDefault() {}, stopPropagation() {} }); }
    focus() { doc.activeElement = this; }
    blur() { if (doc.activeElement === this) doc.activeElement = null; }
    contains(node) {
      if (node === this) return true;
      for (const c of this.children) if (c.contains(node)) return true;
      return false;
    }
    querySelectorAll(selector) {
      const out = [];
      const match = (node) => {
        if (selector.startsWith('.')) return node.classList.contains(selector.slice(1));
        if (selector.startsWith('#')) return node.id === selector.slice(1);
        return node.tagName.toLowerCase() === selector.toLowerCase();
      };
      const walk = (node) => {
        for (const c of node.children) {
          if (match(c)) out.push(c);
          walk(c);
        }
      };
      walk(this);
      return out;
    }
    querySelector(selector) { return this.querySelectorAll(selector)[0] || null; }
  }

  const body = new FakeNode('BODY');
  const overlays = new FakeNode('DIV');
  overlays.id = 'overlays';
  body.append(overlays);
  const doc = {
    body,
    documentElement: body,
    activeElement: null,
    createElement: (tag) => new FakeNode(tag),
    createDocumentFragment: () => new FakeNode('#FRAGMENT'),
    getElementById: (id) => body.querySelector('#' + id),
    addEventListener: () => {},
    removeEventListener: () => {},
    querySelector: (s) => body.querySelector(s),
    querySelectorAll: (s) => body.querySelectorAll(s),
  };
  globalThis.document = doc;
  globalThis.requestAnimationFrame = (fn) => fn();
  globalThis.window = {
    addEventListener() {},
    removeEventListener() {},
    matchMedia: () => ({ matches: false, addEventListener() {}, removeEventListener() {} }),
    innerWidth: 1280,
    innerHeight: 800,
  };
  return { doc, body };
}

test('#9993: search field labels preserve exact offsets and omit invalid numeric offsets', () => {
  const fields = [
    {name:'offsetfixture_exact',offset:'+0x20000000000001'},
    {name:'offsetfixture_negative',offset:'-0x20'},
    {name:'offsetfixture_bigint',offset:9007199254740993n},
    {name:'offsetfixture_rounded',offset:2 ** 53},
    {name:'offsetfixture_object',offset:[42]},
    {name:'offsetfixture_fraction',offset:3.7},
    {name:'offsetfixture_exponent',offset:'1e3'},
    {name:'offsetfixture_decimal',offset:'3.0'},
    {name:'offsetfixture_zero',offset:0},
  ];
  const rows = unifiedSearch({fields},'offsetfixture').items;
  const sub = name => rows.find(r=>r.name==='offsetfixture_'+name)?.sub;
  assert.equal(sub('exact'),'+0x20000000000001');
  assert.equal(sub('negative'),'-0x20');
  assert.equal(sub('bigint'),'+0x20000000000001');
  assert.equal(sub('rounded'),'');
  assert.equal(sub('object'),'');
  assert.equal(sub('fraction'),'');
  assert.equal(sub('exponent'),'');
  assert.equal(sub('decimal'),'');
  assert.equal(sub('zero'),'+0x0');
});


test('#9993: stop during a later page preserves the count of retained search matches', async () => {
  const {body} = installFakeDom();
  const region = {id:'text', name:'text', exec:true, size:64n, vmAddr:0n};
  const state = new Map([['fileInfo',{name:'fixture.bin'}],['currentRegion',region],['regions',[region]],['searchKind','text'],['searchQuery','needle']]);
  let secondPage, requested = 0;
  const app = {backend:{gen:1},store:{get:k=>state.get(k),set:p=>{for(const [k,v] of Object.entries(p))state.set(k,v);}},analysisQueries:{
    snapshot:async()=>({}),
    search:async(_snapshot,_query,page)=>{requested++;if(page.offset===0)return {value:[{addr:1n,text:'needle a'},{addr:2n,text:'needle b'}],completeness:'complete',page:{next:2}};return new Promise(resolve=>{secondPage=resolve;});}
  }};
  const flush = async () => { for(let i=0;i<16;i++)await Promise.resolve(); };
  showSearch(app);
  const go = body.querySelectorAll('button').find(b=>b.textContent===t('btn.find'));
  assert.ok(go);
  go.click();
  await flush();
  const more = body.querySelectorAll('.tappable').find(b=>b.textContent===t('search.showMore',{n:150}));
  assert.ok(more);
  more.click();
  await flush();
  assert.equal(requested,2);
  assert.equal(go.textContent,t('btn.stop'));
  go.click();
  assert.ok(body.querySelectorAll('.hint').some(n=>n.textContent===t('search.stopped',{n:2})));
  secondPage({value:[{addr:3n,text:'needle c'}],completeness:'partial',page:{next:null}});
  await flush();
  assert.ok(body.querySelectorAll('.hint').some(n=>n.textContent===t('search.stopped',{n:2})));
  body.querySelector('.sheet-done')?.click();
});
