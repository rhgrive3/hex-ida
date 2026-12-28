import test from 'node:test';
import assert from 'node:assert/strict';

class MiniClassList {
  constructor(el) { this.el = el; this.set = new Set(); }
  add(...names) { for (const n of names) if (n) this.set.add(n); this._sync(); }
  remove(...names) { for (const n of names) this.set.delete(n); this._sync(); }
  toggle(name, force) {
    const next = force === undefined ? !this.set.has(name) : Boolean(force);
    if (next) this.add(name); else this.remove(name);
    return next;
  }
  contains(name) { return this.set.has(name); }
  _sync() { this.el._className = [...this.set].join(' '); }
}

class MiniNode {
  constructor(tag, doc) {
    this.tagName = String(tag).toUpperCase();
    this.ownerDocument = doc;
    this.parentElement = null;
    this.childNodes = [];
    this.attrs = new Map();
    this.dataset = {};
    this.style = { setProperty() {} };
    this.classList = new MiniClassList(this);
    this.listeners = new Map();
    this.hidden = false;
    this.disabled = false;
    this.tabIndex = -1;
    this.scrollTop = 0;
    this._text = '';
    this._className = '';
    this.id = '';
    this.lang = 'ja';
  }
  get className() { return this._className; }
  set className(v) {
    this.classList.set = new Set(String(v || '').split(/\s+/).filter(Boolean));
    this._className = [...this.classList.set].join(' ');
  }
  get children() { return this.childNodes.filter((n) => n instanceof MiniNode); }
  get firstElementChild() { return this.children[0] || null; }
  get isConnected() { return true; }
  get textContent() {
    if (!this.childNodes.length) return this._text;
    return this._text + this.children.map((n) => (typeof n === 'string' ? n : n.textContent)).join('');
  }
  set textContent(val) { this.childNodes = []; this._text = String(val ?? ''); }
  setAttribute(k, v) { this.attrs.set(String(k), String(v)); if (k === 'lang') this.lang = String(v); }
  getAttribute(k) { return this.attrs.get(String(k)) ?? null; }
  append(...nodes) {
    for (const n of nodes) {
      if (n == null) continue;
      if (typeof n === 'string') {
        const t = this.ownerDocument.createTextNode(n);
        t.parentElement = this;
        this.childNodes.push(t);
      } else {
        n.parentElement = this;
        this.childNodes.push(n);
      }
    }
  }
  replaceChildren(...nodes) { this.childNodes = []; this._text = ''; this.append(...nodes); }
  addEventListener() {}
  removeEventListener() {}
  querySelector(sel) { return this.querySelectorAll(sel)[0] || null; }
  querySelectorAll(sel) {
    const out = [];
    const match = (n) => {
      if (sel.startsWith('.')) return n.classList.contains(sel.slice(1));
      if (sel.startsWith('#')) return n.id === sel.slice(1);
      return n.tagName === sel.toUpperCase();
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
  closest() { return null; }
  focus() {}
}

function setupDom(lang = 'ja') {
  const doc = {
    documentElement: null,
    body: null,
    createElement: (tag) => new MiniNode(tag, doc),
    createTextNode: (t) => { const n = new MiniNode('#TEXT', doc); n._text = String(t); return n; },
    getElementById: () => null,
    querySelector: () => null,
    querySelectorAll: () => [],
    addEventListener: () => {},
    removeEventListener: () => {},
  };
  const root = new MiniNode('html', doc);
  root.lang = lang;
  const body = new MiniNode('body', doc);
  doc.documentElement = root;
  doc.body = body;
  globalThis.document = doc;
  globalThis.window = globalThis;
  globalThis.requestAnimationFrame = (fn) => setTimeout(fn, 0);
  return { root };
}

setupDom('ja');
const { formatAnalysisStatus } = await import('../../js/ui/product-hardened.js');
const { setLang } = await import('../../js/i18n.js');

test('formatAnalysisStatus avoids unconditional Confirmed when classification is UNKNOWN', () => {
  setLang('ja');
  setupDom('ja');
  const unknownComplete = formatAnalysisStatus('complete', 'UNKNOWN');
  assert.notEqual(unknownComplete.key, 'confirmed');
  assert.notEqual(unknownComplete.label, '確認済み');
  assert.equal(unknownComplete.label, '解析完了・コードの出所は不明です');
  assert.equal(formatAnalysisStatus('partial', 'UNKNOWN').label, '一部を解析・コードの出所は不明です');
  assert.equal(unknownComplete.badge.dataset.evidence, 'unverified');

  const appComplete = formatAnalysisStatus('complete', 'APPLICATION');
  assert.equal(appComplete.key, 'confirmed');
  assert.equal(appComplete.label, '確認済み');

  const backwardCompat = formatAnalysisStatus('complete');
  assert.equal(backwardCompat.key, 'confirmed');
  assert.equal(backwardCompat.label, '確認済み');

  setLang('en');
  setupDom('en');
  const unknownCompleteEn = formatAnalysisStatus('complete', 'UNKNOWN');
  assert.notEqual(unknownCompleteEn.key, 'confirmed');
  assert.notEqual(unknownCompleteEn.label, 'Confirmed');
  assert.equal(unknownCompleteEn.label, 'Analysis complete. Code origin unknown.');
  assert.equal(unknownCompleteEn.badge.getAttribute('aria-label'), unknownCompleteEn.label);
  assert.equal(formatAnalysisStatus('partial', 'UNKNOWN').label, 'Partial analysis. Code origin unknown.');
});

test('Overview basic facts separates role classification and analysis completeness without contradiction', async () => {
  setLang('ja');
  const { root } = setupDom('ja');
  const fs = await import('node:fs');
  const src = fs.readFileSync(new URL('../../js/ui/product-hardened.js', import.meta.url), 'utf8');
  assert.match(src, /役割の分類/);
  assert.match(src, /解析の完了度/);
  assert.match(src, /formatAnalysisStatus\(result\.completeness,\s*roleClass\)/);
  assert.ok(root);
});
