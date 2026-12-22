/** UI code finds its nodes by an explicit marker, not by their position:
 *  REG-UI-LOADING-LABEL, REG-UI-TABS-REPLACEMENT-KEY. */
import test, { before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';

class Node {
  constructor(tag) {
    this.tag = tag; this.parentNode = null; this.children = [];
    this.attrs = {}; this.dataset = {}; this.listeners = {}; this.style = {};
    this.classList = { add() {}, remove() {}, toggle() {} };
  }
  get parentElement() { return this.parentNode; }
  get isConnected() { return this === document.body || !!this.parentNode?.isConnected; }
  setAttribute(name, value) { this.attrs[name] = String(value); }
  getAttribute(name) { return this.attrs[name] ?? null; }
  addEventListener(type, fn) { this.listeners[type] = fn; }
  remove() {
    if (this.parentNode) this.parentNode.children = this.parentNode.children.filter((n) => n !== this);
    this.parentNode = null;
  }
  append(...nodes) { for (const n of nodes) { n.remove(); n.parentNode = this; this.children.push(n); } }
  replaceChildren(...nodes) { for (const n of [...this.children]) n.remove(); this.append(...nodes); }
  matches(selector) {
    if (selector.startsWith('.')) return String(this.className || '').split(' ').includes(selector.slice(1));
    const [, name, value] = /^\[([\w-]+)(?:="([^"]*)")?\]$/.exec(selector);
    const own = name.startsWith('data-')
      ? this.dataset[name.slice(5).replace(/-(\w)/g, (_, c) => c.toUpperCase())] : this.attrs[name];
    return own !== undefined && (value === undefined || own === value);
  }
  querySelectorAll(selector) {
    return this.children.flatMap((n) => [...(n.matches(selector) ? [n] : []), ...n.querySelectorAll(selector)]);
  }
  querySelector(selector) { return this.querySelectorAll(selector)[0] || null; }
  closest() { return document.main; }
  focus() { document.activeElement = this; }
}

const saved = {};
let ui;
before(async () => {
  for (const key of ['document', 'requestAnimationFrame']) saved[key] = globalThis[key];
  globalThis.document = {
    documentElement: { lang: 'en' },
    createElement: (tag) => new Node(tag),
    getElementById: () => null,
    querySelector: () => null,
  };
  document.body = new Node('body');
  document.main = new Node('main');
  document.body.append(document.main);
  globalThis.requestAnimationFrame = (fn) => fn();
  ui = await import('../../js/ui/primitives.js');
});
after(() => { for (const key of Object.keys(saved)) globalThis[key] = saved[key]; });

test('REG-UI-LOADING-LABEL: progress text updates the label, whatever is appended after it', () => {
  const state = ui.loadingState('Loading');
  state.append(document.createElement('span'));
  const label = ui.loadingLabel(state);
  assert.equal(label.textContent, 'Loading');
  assert.equal(ui.loadingLabel(null), null);
  const source = fs.readFileSync(new URL('../../js/ui/product-base.js', import.meta.url), 'utf8');
  assert.equal(source.match(/loadingLabel\(loadingEl\)/g)?.length, 2, 'string scan and decompile progress');
  assert.doesNotMatch(source, /loadingEl\.querySelector/);
});

test('REG-UI-TABS-REPLACEMENT-KEY: focus goes to the rebuilt copy of the same tab bar', () => {
  const items = [{ id: 'one', label: 'One' }, { id: 'two', label: 'Two' }];
  const make = (active, onChange) => ui.tabs(items, active, onChange, { panelId: 'function-panel' });
  const other = ui.tabs(items, 'one', null, { panelId: 'other-panel' });
  const rebuilt = make('two', null);
  const bar = make('one', () => document.main.replaceChildren(other, rebuilt));
  document.main.replaceChildren(bar);
  bar.children[0].focus();
  bar.listeners.keydown({ key: 'ArrowRight', preventDefault() {}, stopPropagation() {} });
  assert.equal(document.activeElement, rebuilt.children[1]);
});
