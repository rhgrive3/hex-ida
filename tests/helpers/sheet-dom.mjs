/**
 * Enough of a document to open a js/ui.js Sheet in Node and read or press what
 * it shows. Installs the globals and returns the element that holds sheets.
 */
function dom() {
  const make = (tag) => {
    const classes = new Set();
    const listeners = new Map();
    const node = {
      tagName:String(tag).toUpperCase(), children:[], isConnected:true, dataset:{}, style:{ setProperty() {} }, _text:'', value:'', attributes:new Map(),
      get childNodes() { return this.children; },
      get firstChild() { return this.children[0] || null; },
      get firstElementChild() { return this.children.find(child => child.tagName) || null; },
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
      prepend(...nodes) { const previous = this.children; this.children = []; this.append(...nodes, ...previous); },
      replaceChildren(...nodes) { this.children = []; this._text = ''; this.append(...nodes); },
      remove() { if (this.parentNode) this.parentNode.children = this.parentNode.children.filter((c) => c !== this); },
      addEventListener(type, fn) { listeners.set(type, [...(listeners.get(type) || []), fn]); }, removeEventListener() {},
      dispatchEvent(event) { for (const fn of listeners.get(event.type) || []) fn.call(this, event); return !event.defaultPrevented; },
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

export function installSheetDom() {
  const { document, overlays } = dom();
  globalThis.document = document;
  globalThis.window = { addEventListener() {}, removeEventListener() {}, location:{ search:'' }, matchMedia:() => ({ matches:false, addEventListener() {} }) };
  globalThis.requestAnimationFrame = (fn) => { fn(); return 1; };
  globalThis.localStorage ??= { getItem:() => null, setItem() {}, removeItem() {} };
  return overlays;
}
