import test from 'node:test';
import assert from 'node:assert/strict';
import { methodCodeAddress } from '../js/class-methods.js';
import fs from 'node:fs';

import { createDecompilerProvenanceView } from '../js/ui/decompiler-provenance.js';

function makeMinimalDom() {
  const docListeners = new Map();
  const add = (type, fn, cap) => {
    const key = `${type}:${Boolean(cap)}`;
    if (!docListeners.has(key)) docListeners.set(key, new Set());
    docListeners.get(key).add(fn);
  };
  const remove = (type, fn, cap) => {
    const key = `${type}:${Boolean(cap)}`;
    docListeners.get(key)?.delete(fn);
  };
  class El {
    constructor(tag) {
      this.tagName = tag.toUpperCase();
      this.className = '';
      this.children = [];
      this.attributes = new Map();
      this.dataset = {};
      this.style = {};
      this.hidden = false;
      this.disabled = false;
      this.isConnected = true;
      this._text = '';
      this.classList = {
        _set: new Set(),
        add: (...cs) => cs.forEach((c) => this.classList._set.add(c)),
        remove: (...cs) => cs.forEach((c) => this.classList._set.delete(c)),
        toggle: (c, f) => {
          const on = f === undefined ? !this.classList._set.has(c) : Boolean(f);
          if (on) this.classList._set.add(c); else this.classList._set.delete(c);
          return on;
        },
        contains: (c) => this.classList._set.has(c),
      };
    }
    get textContent() { return this._text; }
    set textContent(v) { this._text = String(v ?? ''); }
    append(...nodes) { this.children.push(...nodes); }
    prepend(...nodes) { this.children.unshift(...nodes); }
    replaceChildren(...nodes) { this.children = [...nodes]; }
    setAttribute(k, v) { this.attributes.set(k, String(v)); }
    getAttribute(k) { return this.attributes.get(k) ?? null; }
    addEventListener() {}
    removeEventListener() {}
    contains(n) { return n === this || this.children.some((c) => c?.contains?.(n)); }
    querySelector() { return null; }
    querySelectorAll() { return []; }
  }
  const doc = {
    createElement: (tag) => new El(tag),
    createTextNode: (t) => ({ textContent: String(t) }),
    addEventListener: add,
    removeEventListener: remove,
    body: new El('body'),
    documentElement: new El('html'),
  };
  return { doc, docListeners };
}

// R2-T2-1: renderFlowTab, renderCalls, and renderEvidenceTab use tabRenderScope.spawn(tabSignal)
test('R2-T2-1: product-base renderFlowTab and renderCalls spawn per-render tabSignal via tabRenderScope', () => {
  const src = fs.readFileSync('js/ui/product-base.js', 'utf8');
  assert.match(src, /const renderFlowTab = async \(\) => \{\s*const tabSignal = tabRenderScope\.spawn\('render-flow'\);/);
  assert.match(src, /const renderCalls = async \(\) => \{\s*const tabSignal = tabRenderScope\.spawn\('render-calls'\);/);
  assert.match(src, /const renderEvidenceTab = async \(\) => \{\s*const tabSignal = tabRenderScope\.spawn\('render-evidence'\);/);
  const calls = src.slice(src.indexOf('const renderCalls = async'), src.indexOf('const renderEvidence = (res)'));
  assert.match(calls, /const autoWasm = programAutoWasm\(app\);/);
  assert.match(calls, /await app\.localCallGraph\(addr, \{ signal:tabSignal, autoWasm \}\)/);
  assert.match(calls, /const program = preview \? preview\.program : await app\.ensureProgram\(\{ signal:tabSignal, autoWasm \}\);\s*if \(!viewCurrent\(\) \|\| tabSignal\.aborted\) return;/);
});

// R2-T2-2: decompiler-provenance guards already-aborted signal and detaches pointerdown via destroy()
test('R2-T2-2: createDecompilerProvenanceView skips listener when pre-aborted and cleans up on destroy()', () => {
  const prevDoc = globalThis.document;
  const { doc, docListeners } = makeMinimalDom();
  globalThis.document = doc;
  try {
    const query = {
      value: { pseudocode: 'int main(void) {\n  return 0;\n}', lines: [] },
      completeness: 'complete',
    };

    // Case 1: already-aborted signal must not register document pointerdown
    const preAborted = new AbortController();
    preAborted.abort('already-gone');
    const v1 = createDecompilerProvenanceView(query, { signal: preAborted.signal });
    assert.equal(docListeners.get('pointerdown:true')?.size || 0, 0);
    assert.equal(typeof v1.destroy, 'function');

    // Case 2: no signal passed -> registers listener, destroy() removes it cleanly
    const v2 = createDecompilerProvenanceView(query, {});
    assert.equal(docListeners.get('pointerdown:true')?.size || 0, 1);
    v2.destroy();
    assert.equal(docListeners.get('pointerdown:true')?.size || 0, 0);

    // Case 3: active signal -> abort removes listener
    const ac = new AbortController();
    createDecompilerProvenanceView(query, { signal: ac.signal });
    assert.equal(docListeners.get('pointerdown:true')?.size || 0, 1);
    ac.abort('route-left');
    assert.equal(docListeners.get('pointerdown:true')?.size || 0, 0);
  } finally {
    if (prevDoc === undefined) delete globalThis.document;
    else globalThis.document = prevDoc;
  }
});

// R2-T2-3: product-evidence-hardened disposes scrollStrip on teardown
test('R2-T2-3: product-evidence-hardened renderCanonicalEvidence returns dispose calling tabbar.disposeScrollStrip', () => {
  const src = fs.readFileSync('js/ui/product-evidence-hardened.js', 'utf8');
  assert.match(src, /return \{ root:s\.root, dispose:\(\) => \{[^}]*tabbar\.disposeScrollStrip\?\.\(\);[^}]*\} \};/);
});

// R2-T2-4: panels-base showClass safely rejects empty/boolean/NaN/negative/invalid fnVa
test('R2-T2-4: panels-base showClass C++ RTTI branch safely normalizes fnVa without BigInt crash', () => {
  // The page takes every address from js/class-methods.js, so check the values themselves.
  for (const fnVa of [null, undefined, true, false, '', '   ', 'not-an-address', NaN, Infinity, 1.5, 2 ** 60, -1, -1n]) {
    assert.equal(methodCodeAddress({ fnVa }), null, String(fnVa));
  }
  assert.equal(methodCodeAddress({ fnVa: ' 0x1000 ' }), 0x1000n);
  assert.equal(methodCodeAddress({ fnVa: 4096 }), 0x1000n);
  assert.equal(methodCodeAddress({ fnVa: 0x1000n }), 0x1000n);
  assert.match(fs.readFileSync('js/panels-base.js', 'utf8'), /const virtuals = cxxVirtualMethods\(cxxClass\);/);
});

// R2-T2-5: css/app.css removes undefined --border/--fg and keeps unified 32px .integrity-banner-close
test('R2-T2-5: css/app.css uses defined --separator/--label tokens and unified 32px integrity banner close button', () => {
  const css = fs.readFileSync('css/app.css', 'utf8');
  assert.doesNotMatch(css, /var\(--border\)/);
  assert.doesNotMatch(css, /var\(--fg\)/);
  assert.match(css, /\.nav-history-btn[\s\S]*?var\(--separator,\s*#d1d5db\)/);
  assert.match(css, /\.nav-history-btn[\s\S]*?var\(--label,\s*inherit\)/);
  const closeDefs = css.match(/\.integrity-banner-close\s*\{/g) || [];
  assert.equal(closeDefs.length, 1, 'duplicate .integrity-banner-close definitions must be unified');
  assert.match(css, /\.integrity-banner-close\s*\{[^}]*min-width:\s*32px;[^}]*min-height:\s*32px;/);
});

// R2-T2-6: tools.js showTypes guards + tools.js & tools-base.js renderGraph dispose
test('R2-T2-6: tools.js showTypes has AbortController/epoch guards and graph panels dispose renderGraph', () => {
  const tools = fs.readFileSync('js/tools.js', 'utf8');
  const toolsBase = fs.readFileSync('js/tools-base.js', 'utf8');

  // showTypes guards
  assert.match(tools, /controller\.abort\('types-sheet-closed'\)/);
  assert.match(tools, /api\.types\(snapshot, \{ functionId:addr \}, \{ offset:0, limit:600 \}, \{ signal: controller\.signal \}\), \{ signal: controller\.signal \}/);

  // tools.js showCallGraphPanel disposes graph in onClose, before redraw, and on error
  assert.equal((tools.match(/disposeCurrentGraph\(\);/g) || []).length, 3);

  // tools-base.js showCfg and showCallGraphPanel dispose graph
  assert.match(toolsBase, /export async function showCfg[\s\S]*?currentGraph\?\.dispose\?\.\(\);/);
  assert.match(toolsBase, /export async function showCallGraphPanel[\s\S]*?disposeCurrentGraph\(\);[\s\S]*?disposeCurrentGraph\(\);/);
});

// R2-T2-7: product-base keeps classTreeBar and removes duplicate virtualTree entry banner
test('R2-T2-7: product-base explorer classes scope keeps classTreeBar without duplicate ui-class-tree-entry button', () => {
  const src = fs.readFileSync('js/ui/product-base.js', 'utf8');
  assert.match(src, /ui-explorer-class-tree-bar/);
  assert.match(src, /ui-class-tree-btn/);
  assert.doesNotMatch(src, /if \(virtualTree && typeof virtualTree\.getChildren === 'function' && current\(\)\)/);
  assert.match(src, /Analyse the app/); // !virtualTree guidance preserved
});

// R2-T2-8: tools-base showCxxClasses & showIl2cpp guard IME composition on Enter
test('R2-T2-8: tools-base showCxxClasses and showIl2cpp search inputs guard IME composition', () => {
  const toolsBase = fs.readFileSync('js/tools-base.js', 'utf8');
  assert.match(toolsBase, /search\.addEventListener\('keydown', \(e\) => \{ if \(e\.isComposing \|\| e\.keyCode === 229\) return; if \(e\.key === 'Enter'\) render\(\); \}\);/);
  assert.match(toolsBase, /search\.addEventListener\('keydown', \(e\) => \{ if \(e\.isComposing \|\| e\.keyCode === 229\) return; if \(e\.key === 'Enter'\) run\(\); \}\);/);
});
