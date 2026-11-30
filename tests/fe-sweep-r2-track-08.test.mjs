import test from 'node:test';
import assert from 'node:assert/strict';
import { renderBeginnerWorkflowPanel } from '../js/ui/beginner/beginner-workflow-panel.js';

class StrictDomNode {
  constructor(tag) {
    this.tagName = String(tag).toUpperCase();
    this.parentNode = null;
    this.childNodes = [];
    this.attributes = new Map();
    this.listeners = new Map();
    this.className = '';
    this.textContent = '';
  }
  get children() { return this.childNodes; }
  get firstChild() { return this.childNodes[0] || null; }
  setAttribute(k, v) { this.attributes.set(k, String(v)); }
  getAttribute(k) { return this.attributes.get(k) ?? null; }
  addEventListener(type, fn) {
    if (!this.listeners.has(type)) this.listeners.set(type, []);
    this.listeners.get(type).push(fn);
  }
  removeEventListener(type, fn) {
    const arr = this.listeners.get(type);
    if (!arr) return;
    const idx = arr.indexOf(fn);
    if (idx >= 0) arr.splice(idx, 1);
  }
  contains(node) {
    let cur = node;
    while (cur) {
      if (cur === this) return true;
      cur = cur.parentNode;
    }
    return false;
  }
  appendChild(child) {
    if (child.parentNode) child.parentNode.removeChild(child);
    child.parentNode = this;
    this.childNodes.push(child);
    return child;
  }
  removeChild(child) {
    const idx = this.childNodes.indexOf(child);
    if (idx < 0 || child.parentNode !== this) {
      const err = new Error('The node to be removed is not a child of this node.');
      err.name = 'NotFoundError';
      throw err;
    }
    this.childNodes.splice(idx, 1);
    child.parentNode = null;
    return child;
  }
}

test('R2-T8-01: destroy() removes reparented descendant root via its actual parent without NotFoundError', () => {
  const doc = { createElement: (tag) => new StrictDomNode(tag) };
  const container = new StrictDomNode('div');
  const handle = renderBeginnerWorkflowPanel(container, { progress: { percent: 50, overallStatus: 'running' } }, { doc });

  // Reparent handle.root into a wrapper element inside container
  const wrapper = new StrictDomNode('div');
  wrapper.appendChild(handle.root);
  container.appendChild(wrapper);

  assert.equal(container.contains(handle.root), true);
  assert.equal(handle.root.parentNode, wrapper);

  assert.doesNotThrow(() => handle.destroy());
  assert.equal(handle.root.parentNode, null);
  assert.equal(wrapper.children.length, 0);
  assert.equal(container.children.length, 1, 'wrapper sibling/ancestor must remain intact');

  // Re-mounting on the same container works cleanly (ACTIVE_PANELS was cleaned up)
  const handle2 = renderBeginnerWorkflowPanel(container, null, { doc });
  assert.equal(handle2.root.parentNode, container);
  handle2.destroy();
});
