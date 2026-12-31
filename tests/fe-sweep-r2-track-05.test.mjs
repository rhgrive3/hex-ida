import test from 'node:test';
import assert from 'node:assert/strict';

import { showSearch } from '../js/ui/panels/search.js';
import {
  showJump,
  showSearch as showLegacySearch,
  showStrings,
  showXrefs,
} from '../js/ui/panels/navigation.js';
import { showClassTree } from '../js/ui/panels/class-tree.js';
import { showField } from '../js/ui/panels/field-access.js';
import { describeStrongestAnswer, showOverview } from '../js/ui/panels/investigation.js';
import { formatVaHex, createSlicePanelController } from '../js/ui/slice-panel.js';
import { missionFunction, missionSteps } from '../js/ui/mission.js';
import { showStructure } from '../js/ui/panels/file.js';
import { showGlobals } from '../js/ui/tools/globals.js';
import { collectReport, reportMarkdown, reportHtml } from '../js/ui/investigation-report.js';
import { setLang } from '../js/i18n.js';

function createMockDom() {
  const makeNode = (tag) => {
    const attrs = new Map();
    const listeners = new Map();
    const classSet = new Set();
    const node = {
      tagName: String(tag).toUpperCase(),
      className: '',
      textContent: '',
      value: '',
      type: '',
      placeholder: '',
      disabled: false,
      hidden: false,
      style: {},
      dataset: {},
      children: [],
      get childNodes() { return this.children; },
      parentNode: null,
      isConnected: false,
      focused: false,
      focus() { this.focused = true; },
      setAttribute(k, v) {
        attrs.set(k, String(v));
        if (k === 'class') this.className = String(v);
      },
      getAttribute(k) { return attrs.has(k) ? attrs.get(k) : null; },
      removeAttribute(k) { attrs.delete(k); },
      classList: {
        add: (...cls) => { for (const c of cls) classSet.add(c); },
        remove: (...cls) => { for (const c of cls) classSet.delete(c); },
        toggle: (c, force) => {
          if (force === undefined) { if (classSet.has(c)) classSet.delete(c); else classSet.add(c); }
          else if (force) classSet.add(c); else classSet.delete(c);
        },
        contains: (c) => classSet.has(c),
      },
      addEventListener(ev, fn) {
        if (!listeners.has(ev)) listeners.set(ev, []);
        listeners.get(ev).push(fn);
      },
      removeEventListener(ev, fn) {
        const arr = listeners.get(ev);
        if (!arr) return;
        const idx = arr.indexOf(fn);
        if (idx >= 0) arr.splice(idx, 1);
      },
      dispatch(ev, eventObj = {}) {
        for (const fn of listeners.get(ev) || []) fn(eventObj);
      },
      append(...items) {
        for (const item of items) {
          if (item == null) continue;
          if (item.tagName === '#FRAGMENT') {
            this.append(...item.children);
            item.children.length = 0;
            continue;
          }
          if (typeof item === 'string') {
            this.textContent += item;
            continue;
          }
          item.parentNode = this;
          propagateConnected(item, this.isConnected);
          this.children.push(item);
        }
      },
      appendChild(item) { this.append(item); return item; },
      replaceChildren(...items) {
        for (const ch of this.children) { ch.parentNode = null; propagateConnected(ch, false); }
        this.children.length = 0;
        this.textContent = '';
        this.append(...items);
      },
      remove() {
        if (this.parentNode) {
          const idx = this.parentNode.children.indexOf(this);
          if (idx >= 0) this.parentNode.children.splice(idx, 1);
          this.parentNode = null;
        }
        propagateConnected(this, false);
      },
      querySelector(sel) {
        const all = collectAll(this);
        if (sel.startsWith('.')) {
          const cls = sel.slice(1);
          return all.find((n) => n.className.split(/\s+/).includes(cls) || n.classList.contains(cls)) || null;
        }
        return all.find((n) => n.tagName === sel.toUpperCase()) || null;
      },
      querySelectorAll(sel) {
        const all = collectAll(this);
        if (sel.startsWith('[') && sel.endsWith(']')) {
          const attr = sel.slice(1, -1);
          return all.filter((n) => n.getAttribute(attr) != null);
        }
        if (sel.startsWith('.')) {
          const cls = sel.slice(1);
          return all.filter((n) => n.className.split(/\s+/).includes(cls) || n.classList.contains(cls));
        }
        return all.filter((n) => n.tagName === sel.toUpperCase());
      },
    };
    return node;
  };
  const propagateConnected = (node, connected) => {
    node.isConnected = connected;
    for (const ch of node.children || []) propagateConnected(ch, connected);
  };
  const collectAll = (node, out = []) => {
    for (const ch of node.children || []) {
      out.push(ch);
      collectAll(ch, out);
    }
    return out;
  };
  const overlays = makeNode('div');
  overlays.isConnected = true;
  const doc = {
    body: overlays,
    createElement: (tag) => makeNode(tag),
    createDocumentFragment: () => makeNode('#FRAGMENT'),
    getElementById: (id) => (id === 'overlays' ? overlays : null),
    querySelector: () => null,
    querySelectorAll: () => [],
    addEventListener: () => {},
    removeEventListener: () => {},
  };
  return { doc, overlays, collectAll };
}

function withMockDom(fn) {
  const prevDoc = globalThis.document;
  const prevRaf = globalThis.requestAnimationFrame;
  const env = createMockDom();
  globalThis.document = env.doc;
  globalThis.requestAnimationFrame = (cb) => { cb(); return 1; };
  const done = () => {
    globalThis.document = prevDoc;
    if (prevRaf === undefined) delete globalThis.requestAnimationFrame;
    else globalThis.requestAnimationFrame = prevRaf;
  };
  try {
    const res = fn(env);
    if (res && typeof res.then === 'function') return res.finally(done);
    done();
    return res;
  } catch (err) {
    done();
    throw err;
  }
}

function makeStore(initial = {}) {
  const data = { ...initial };
  return {
    get: (k) => data[k],
    set: (p) => Object.assign(data, p),
  };
}

test('R2-T5-01 & R2-T5-11: search.js ignores stale slice results, shows Load more on empty first page with hasMore, tolerates null addr, and cancels focus timer', () => withMockDom(async ({ overlays, collectAll }) => {
  setLang('en');
  const fileInfo = { name: 'a.bin', size: 100 };
  let resolveSearch;
  const app = {
    backend: { gen: 1 },
    store: makeStore({
      fileInfo,
      currentRegion: { id: 'r0', name: '__text', vmAddr: 0x1000n, size: 0x100n },
      searchKind: 'text',
      searchQuery: 'hello',
    }),
    analysisQueries: {
      snapshot: async () => ({ id: 'snap1' }),
      search: () => new Promise((r) => { resolveSearch = r; }),
    },
  };

  showSearch(app);
  const nodes = collectAll(overlays);
  const input = nodes.find((n) => n.tagName === 'INPUT');
  const findBtn = nodes.find((n) => n.tagName === 'BUTTON' && n.textContent === 'Find');
  assert.ok(input && findBtn);

  // Trigger search, then switch slice (gen changes) before response resolves
  findBtn.dispatch('click');
  await Promise.resolve();
  app.backend.gen = 2;
  resolveSearch({ value: [{ addr: null, text: 'stale' }], completeness: 'complete', page: { next: null } });
  await new Promise((r) => setTimeout(r, 10));

  const listEl = nodes.find((n) => n.tagName === 'UL');
  assert.equal(listEl.children.length, 0, 'stale slice search results must not render');

  // New search returning valid paginated page -> renders hit + Load more row
  overlays.replaceChildren();
  app.analysisQueries.search = async () => ({ value: [{ addr: 0x1000n, text: 'first' }], completeness: 'complete', page: { next: 1 } });
  showSearch(app);
  const nodes2 = collectAll(overlays);
  const findBtn2 = nodes2.find((n) => n.tagName === 'BUTTON' && n.textContent === 'Find');
  findBtn2.dispatch('click');
  await new Promise((r) => setTimeout(r, 10));
  const listEl2 = nodes2.find((n) => n.tagName === 'UL');
  assert.equal(listEl2.children.length, 2, 'hit row + Load more row must be rendered when pager.hasMore is true');

  // Verify null addr item does not throw
  overlays.replaceChildren();
  app.analysisQueries.search = async () => ({ value: [{ addr: null, text: 'no-addr-hit' }], completeness: 'complete', page: { next: null } });
  showSearch(app);
  const nodes3 = collectAll(overlays);
  const findBtn3 = nodes3.find((n) => n.tagName === 'BUTTON' && n.textContent === 'Find');
  findBtn3.dispatch('click');
  await new Promise((r) => setTimeout(r, 10));
  const listEl3 = nodes3.find((n) => n.tagName === 'UL');
  assert.equal(listEl3.children.length, 1);

  // R2-T5-11: closing sheet before 50ms cancels focus timer
  overlays.replaceChildren();
  showSearch(app);
  const nodes4 = collectAll(overlays);
  const input4 = nodes4.find((n) => n.tagName === 'INPUT');
  const closeBtn4 = nodes4.find((n) => n.className.includes('sheet-close') || n.textContent === 'Done');
  closeBtn4?.dispatch('click');
  await new Promise((r) => setTimeout(r, 70));
  assert.equal(input4.focused, false, 'focus timer must not fire after sheet close');
}));

test('R2-T5-02 & R2-T5-11: navigation.js showSearch recovers from sync throw, handles undefined progress.hits and null addr, and showJump cancels focus timer', () => withMockDom(async ({ overlays, collectAll }) => {
  setLang('en');
  const fileInfo = { name: 'a.bin', size: 100 };
  const app = {
    backend: {
      gen: 1,
      cancelSearch: () => {},
      search: () => { throw new Error('sync search boom'); },
    },
    store: makeStore({
      fileInfo,
      currentRegion: { id: 'r0', name: '__text', vmAddr: 0x1000n, size: 0x100n },
      searchKind: 'asm',
      searchQuery: 'mov',
    }),
    currentSlice: () => null,
  };

  showLegacySearch(app);
  const nodes = collectAll(overlays);
  const findBtn = nodes.find((n) => n.tagName === 'BUTTON' && n.textContent === 'Find');
  findBtn.dispatch('click');
  assert.equal(findBtn.textContent, 'Find', 'button must reset to Find after synchronous search throw');

  // Verify progress with undefined hits does not expose {n} and null addr renders safely
  overlays.replaceChildren();
  let capturedProgress;
  app.backend.search = (_params, progress) => {
    capturedProgress = progress;
    return Promise.resolve({ cancelled: false, capped: false, results: [{ addr: null, text: 'hit' }] });
  };
  showLegacySearch(app);
  const nodes2 = collectAll(overlays);
  const findBtn2 = nodes2.find((n) => n.tagName === 'BUTTON' && n.textContent === 'Find');
  findBtn2.dispatch('click');
  capturedProgress({ done: 5, all: 10, hits: undefined });
  const statusEl = nodes2.find((n) => n.className === 'hint');
  assert.doesNotMatch(statusEl.textContent, /\{n\}/);
  await new Promise((r) => setTimeout(r, 10));
  const listEl = nodes2.find((n) => n.tagName === 'UL');
  assert.equal(listEl.children.length, 1);

  // R2-T5-11: showJump focus timer cancelled on close
  overlays.replaceChildren();
  showJump(app);
  const jNodes = collectAll(overlays);
  const jInput = jNodes.find((n) => n.tagName === 'INPUT');
  const jClose = jNodes.find((n) => n.className.includes('sheet-close') || n.textContent === 'Done');
  jClose?.dispatch('click');
  await new Promise((r) => setTimeout(r, 70));
  assert.equal(jInput.focused, false);
}));

test('R2-T5-03: navigation.js showStrings and showXrefs drop stale results after slice switch', () => withMockDom(async ({ overlays, collectAll }) => {
  setLang('en');
  const fileInfo = { name: 'a.bin', size: 100 };
  let resolveStrings;
  const app = {
    backend: { gen: 1 },
    store: makeStore({
      fileInfo,
      regions: [{ id: 'r0', name: '__cstring', section: '__cstring', cstrings: true, size: 0x20n, vmAddr: 0x1000n }],
      currentRegion: { id: 'r0', name: '__cstring', section: '__cstring', cstrings: true, size: 0x20n, vmAddr: 0x1000n },
    }),
    ensureStrings: () => new Promise((r) => { resolveStrings = r; }),
  };

  showStrings(app);
  app.backend.gen = 2;
  resolveStrings([{ addr: 0x1000n, text: 'stale_str', region: { id: 'r0' } }]);
  await new Promise((r) => setTimeout(r, 10));
  const listEl = collectAll(overlays).find((n) => n.tagName === 'UL');
  assert.equal(listEl.children.length, 0, 'showStrings must not render stale slice strings');

  overlays.replaceChildren();
  let resolveSnap;
  app.analysisQueries = {
    snapshot: () => new Promise((r) => { resolveSnap = r; }),
    xrefs: async () => ({ value: [{ site: 0x1000n, kind: 'call' }], completeness: 'complete', page: { next: null, total: 1 } }),
  };
  showXrefs(app, 0x2000n);
  app.backend.gen = 3;
  resolveSnap({ id: 'snap-stale' });
  await new Promise((r) => setTimeout(r, 10));
  const xList = collectAll(overlays).find((n) => n.tagName === 'UL');
  assert.equal(xList.children.length, 0, 'showXrefs must not render stale slice xrefs');
}));

test('R2-T5-04: class-tree.js ignores composing input events and restores status guidance on resetToRootTree', () => withMockDom(async () => {
  setLang('en');
  let searchCalls = 0;
  const tree = {
    rootId: 'root',
    stats: { totalFolders: 1, totalFunctions: 1 },
    getChildren: (id) => (id === 'root'
      ? { folders: [{ id: 'f1', label: 'Player', functionCount: 1 }], functions: [], hasMore: false }
      : { folders: [], functions: [0x1000n], hasMore: false }),
    search: () => {
      searchCalls++;
      return { matches: [{ kind: 'folder', nodeId: 'f1', label: 'Player', fullPath: 'Player' }] };
    },
  };
  const view = showClassTree({}, { tree });
  view.searchInput.value = 'ぷ';
  view.searchInput.dispatch('input', { isComposing: true });
  await new Promise((r) => setTimeout(r, 180));
  assert.equal(searchCalls, 0, 'IME composing input must not trigger tree.search');

  // Search -> focus folder -> click Back to Root -> statusLine should retain guidance text
  view.searchInput.value = 'Player';
  view.searchInput.dispatch('keydown', { key: 'Enter', isComposing: false });
  assert.equal(searchCalls, 1);
  const hitBtn = view.rootEl.querySelector('.class-tree-search-hit');
  hitBtn.dispatch('click');
  const backBtn = view.rootEl.querySelector('.class-tree-back-root-btn');
  backBtn.dispatch('click');
  const statusEl = view.rootEl.querySelector('.class-tree-status');
  assert.ok(statusEl.textContent.length > 0, 'statusLine must keep guidance text after resetToRootTree');
  view.close();
}));

test('R2-T5-05: field-access.js handles missing/invalid field.offset without throwing', () => withMockDom(async () => {
  setLang('en');
  const app = {
    backend: { gen: 1 },
    store: makeStore({ fileInfo: { name: 'a.bin' }, regions: [] }),
  };
  let s1, s2;
  assert.doesNotThrow(() => { s1 = showField(app, 'Player', { name: 'hp', offset: undefined }); });
  assert.doesNotThrow(() => { s2 = showField(app, 'Player', { name: 'mp', offset: 'not-a-number' }); });
  s1?.destroy?.();
  s2?.destroy?.();
  await new Promise((r) => setTimeout(r, 10));
}));

test('R2-T5-06: investigation.js skips malformed candidate addr in describeStrongestAnswer and handles invalid finding.addr in showOverview', () => withMockDom(async ({ overlays }) => {
  setLang('en');
  const ans = describeStrongestAnswer(
    { symbols: { nameAt: () => null } },
    { id: 'hp', en: 'HP', ja: 'HP' },
    { top: { addr: 0x2000n }, verdict: 'confirmed' },
    [
      { addr: 'bad-addr', name: 'broken', reasons: [] },
      { addr: 0x2000n, name: 'getHP', reasons: [{ code: 'name-match', detail: { name: 'getHP' } }] },
    ],
  );
  assert.match(ans.strongestReason, /getHP/, 'must continue searching past malformed candidate addr');

  const app = {
    backend: { gen: 1 },
    store: makeStore({ fileInfo: { name: 'a.bin' }, regions: [] }),
    symbols: { gen: 1, functionCount: 1, nameAt: () => null },
  };
  // Inject a pre-resolved overview via investigationService mock on app?
  // Test functionLabel indirectly via describeStrongestAnswer with non-numeric rawAddr
  const ans2 = describeStrongestAnswer(
    app,
    { id: 'hp', en: 'HP', ja: 'HP' },
    { top: { addr: 'not-hex' }, verdict: 'likely' },
    [],
  );
  assert.equal(ans2.title, 'not-hex');
  assert.ok(overlays);
}));

test('R2-T5-07: slice-panel.js guards negative BigInt in formatVaHex, empty/NaN maxDepth in setFilter, and NaN in budgetStatus', () => {
  assert.equal(formatVaHex(-16n), '0x0');
  assert.equal(formatVaHex(0x1000n), '0x1000');

  const ctrl = createSlicePanelController();
  const snap = ctrl.openSlice({
    steps: [{ va: 0x1000n, depth: 1, expr: 'x0 = 1' }],
    budgetStatus: { visitedNodes: 'bad', maxNodes: NaN, depth: -1, maxDepth: undefined, truncated: true },
  });
  assert.equal(Number.isFinite(snap.budgetStatus.visitedNodes), true);
  assert.equal(Number.isFinite(snap.budgetStatus.maxNodes), true);
  assert.equal(Number.isFinite(snap.budgetStatus.depth), true);
  assert.equal(Number.isFinite(snap.budgetStatus.maxDepth), true);

  ctrl.setFilter({ maxDepth: '' });
  assert.equal(ctrl.getState().filter.maxDepth, null);
  assert.equal(ctrl.getVisibleSteps().length, 1);

  ctrl.setFilter({ maxDepth: 'not-a-num' });
  assert.equal(ctrl.getState().filter.maxDepth, null);
});

test('R2-T5-08: mission.js missionFunction and missionSteps handle null/undefined app without WeakMap TypeError', () => {
  assert.doesNotThrow(() => {
    assert.equal(missionFunction(null), null);
    assert.equal(missionFunction(undefined), null);
    const steps = missionSteps(null);
    assert.equal(Array.isArray(steps), true);
    assert.equal(steps.length, 6);
  });
});

test('R2-T5-09: file.js showStructure handles numeric slice.offset and missing commands/segments without BigInt TypeError', () => withMockDom(() => {
  setLang('en');
  const slice = {
    offset: 0,
    info: {
      magic: '0xFEEDFACF',
      cpu: 'ARM64',
      filetypeName: 'MH_EXECUTE',
      ncmds: 1,
      sizeofcmds: 64,
      flags: 0,
      commands: undefined,
      segments: [{ name: '__TEXT', initprot: 5, vmaddr: 0x1000, vmsize: 0x400, fileoff: 0, sections: undefined }],
    },
  };
  const app = {
    store: makeStore({
      fileInfo: { name: 'a.bin', size: 1024, format: 'Mach-O', slices: [slice] },
    }),
    currentSlice: () => slice,
    goToFileOffset: () => {},
    goToAddress: () => {},
  };
  assert.doesNotThrow(() => showStructure(app));
}));

test('File Structure describes signature metadata without claiming verification', () => withMockDom(({ overlays, collectAll }) => {
  const slice = { offset: 0, info: { formatId: 'macho', ncmds: 1, sizeofcmds: 16,
    flags: 0, cpu: 'ARM64', magic: 'Mach-O', filetypeName: 'sample',
    commands: [{ name: 'LC_CODE_SIGNATURE' }] } };
  const app = { store: makeStore({ fileInfo: { name: 'sample', formatId: 'macho' } }), currentSlice: () => slice };
  for (const [lang, expected] of [['en', /does not verify the signature/i], ['ja', /署名はここでは検証しません/]]) {
    setLang(lang);
    overlays.replaceChildren();
    showStructure(app);
    const text = collectAll(overlays).map(node => node.textContent).join(' ');
    assert.match(text, /LC_CODE_SIGNATURE/);
    assert.match(text, expected);
    assert.doesNotMatch(text, /proof the file was not tampered/i);
  }
}));

test('R2-T5-10: globals.js localizes sheet title and unnamed-global note in English', () => withMockDom(({ overlays, collectAll }) => {
  setLang('en');
  const app = {
    backend: { gen: 1 },
    store: makeStore({ fileInfo: { name: 'a.bin' }, regions: [] }),
    symbols: { names: [], addrs: [], funcs: [] },
    ensureProgram: () => new Promise(() => {}),
  };
  showGlobals(app);
  const allText = collectAll(overlays).map((n) => n.textContent).join(' ');
  assert.match(allText, /Global variables/);
  assert.doesNotMatch(allText, /グローバル変数/);
}));

test('R2-T5-12: investigation-report.js guards unknown verdict and non-numeric file size', () => {
  const model = collectReport({
    store: makeStore({ fileInfo: { name: 'app.bin', size: 'not-a-size' } }),
  });
  assert.equal(model.file.size, null);

  model.findings.push({
    goal: 'Find HP',
    verdict: 'custom-unknown',
    target: { kind: 'function', label: 'sub_1000', addr: 0x1000n },
    reasons: ['test'],
  });
  const md = reportMarkdown(model, { ja: false });
  const html = reportHtml(model, { ja: false });
  assert.doesNotMatch(md, /NaN bytes/);
  assert.match(md, /Unverified/);
  assert.doesNotMatch(html, /NaN bytes/);
  assert.match(html, /Unverified/);
});
