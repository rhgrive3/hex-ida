import test from 'node:test';
import assert from 'node:assert/strict';

// Minimal DOM harness for Sheet/panel tests (no external dependencies)
class FakeNode {
  constructor(nodeType = 1) {
    this.nodeType = nodeType;
    this.parentNode = null;
    this.childNodes = [];
  }
  get children() { return this.childNodes.filter((n) => n.nodeType === 1); }
  get childElementCount() { return this.children.length; }
  get isConnected() {
    let cur = this;
    while (cur) {
      if (cur === globalThis.document?.body || cur === globalThis.document?.documentElement) return true;
      cur = cur.parentNode;
    }
    return false;
  }
  contains(target) {
    let cur = target;
    while (cur) {
      if (cur === this) return true;
      cur = cur.parentNode;
    }
    return false;
  }
  append(...nodes) {
    for (const item of nodes) {
      if (item == null) continue;
      if (typeof item === 'string') {
        const tn = new FakeTextNode(item);
        tn.parentNode = this;
        this.childNodes.push(tn);
      } else if (item.nodeType === 11) {
        for (const ch of [...item.childNodes]) {
          ch.parentNode = this;
          this.childNodes.push(ch);
        }
        item.childNodes.length = 0;
      } else {
        if (item.parentNode) item.remove();
        item.parentNode = this;
        this.childNodes.push(item);
      }
    }
  }
  appendChild(node) { this.append(node); return node; }
  replaceChildren(...nodes) {
    for (const ch of this.childNodes) ch.parentNode = null;
    this.childNodes.length = 0;
    this.append(...nodes);
  }
  remove() {
    if (!this.parentNode) return;
    const idx = this.parentNode.childNodes.indexOf(this);
    if (idx >= 0) this.parentNode.childNodes.splice(idx, 1);
    this.parentNode = null;
  }
}

class FakeTextNode extends FakeNode {
  constructor(text) { super(3); this._text = String(text); }
  get textContent() { return this._text; }
  set textContent(v) { this._text = String(v ?? ''); }
}

class FakeDocumentFragment extends FakeNode {
  constructor() { super(11); }
}

class FakeClassList {
  constructor(el) { this.el = el; this.set = new Set(); }
  _sync(str) { this.set = new Set(String(str || '').split(/\s+/).filter(Boolean)); }
  add(...names) { for (const n of names) if (n) this.set.add(n); this.el._className = [...this.set].join(' '); }
  remove(...names) { for (const n of names) this.set.delete(n); this.el._className = [...this.set].join(' '); }
  toggle(name, force) {
    if (force === true) { this.add(name); return true; }
    if (force === false) { this.remove(name); return false; }
    if (this.set.has(name)) { this.remove(name); return false; }
    this.add(name); return true;
  }
  contains(name) { return this.set.has(name); }
}

class FakeElement extends FakeNode {
  constructor(tag) {
    super(1);
    this.tagName = String(tag || 'div').toUpperCase();
    this._className = '';
    this.classList = new FakeClassList(this);
    this.style = {};
    this.dataset = {};
    this.attributes = new Map();
    this.listeners = new Map();
    this.value = '';
    this.hidden = false;
    this.tabIndex = -1;
    this.id = '';
  }
  get className() { return this._className; }
  set className(v) { this._className = String(v || ''); this.classList._sync(this._className); }
  get textContent() { return this.childNodes.map((c) => c.textContent).join(''); }
  set textContent(v) {
    for (const ch of this.childNodes) ch.parentNode = null;
    this.childNodes.length = 0;
    const s = String(v ?? '');
    if (s) {
      const tn = new FakeTextNode(s);
      tn.parentNode = this;
      this.childNodes.push(tn);
    }
  }
  setAttribute(k, v) {
    const val = String(v);
    this.attributes.set(k, val);
    if (k === 'id') this.id = val;
  }
  getAttribute(k) { return this.attributes.has(k) ? this.attributes.get(k) : null; }
  removeAttribute(k) { this.attributes.delete(k); }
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
  dispatch(type, event = {}) {
    const ev = { type, target: this, preventDefault() {}, stopPropagation() {}, ...event };
    for (const fn of [...(this.listeners.get(type) || [])]) fn(ev);
  }
  click() { this.dispatch('click'); }
  focus() {}
  querySelectorAll(selector) {
    const out = [];
    const match = (el) => {
      if (selector.startsWith('.')) return el.classList.contains(selector.slice(1));
      return el.tagName.toLowerCase() === selector.toLowerCase();
    };
    const walk = (node) => {
      for (const ch of node.children) {
        if (match(ch)) out.push(ch);
        walk(ch);
      }
    };
    walk(this);
    return out;
  }
  querySelector(selector) { return this.querySelectorAll(selector)[0] || null; }
}

function installFakeDom() {
  const html = new FakeElement('html');
  html.lang = 'ja';
  const body = new FakeElement('body');
  const overlays = new FakeElement('div');
  overlays.id = 'overlays';
  const toastEl = new FakeElement('div');
  toastEl.id = 'toast';
  body.append(overlays, toastEl);
  html.append(body);

  globalThis.document = {
    documentElement: html,
    body,
    activeElement: null,
    createElement: (tag) => new FakeElement(tag),
    createDocumentFragment: () => new FakeDocumentFragment(),
    getElementById: (id) => (id === 'overlays' ? overlays : id === 'toast' ? toastEl : null),
    addEventListener: () => {},
    removeEventListener: () => {},
    dispatchEvent: () => {},
  };
  globalThis.window = {
    addEventListener: () => {},
    removeEventListener: () => {},
  };
  globalThis.requestAnimationFrame = (fn) => { fn(); return 0; };
  return { overlays };
}

function flushMicrotasks(n = 6) {
  let p = Promise.resolve();
  for (let i = 0; i < n; i++) p = p.then(() => {});
  return p;
}

const { overlays } = installFakeDom();

const { closeAllSheets } = await import('../js/ui.js');
const { collectReport, reportHtml, reportMarkdown } = await import('../js/ui/investigation-report.js');
const { showGlobals } = await import('../js/ui/tools/globals.js');
const { showSearch } = await import('../js/ui/panels/search.js');
const { showSearch: showNavSearch, showStrings, showXrefs } = await import('../js/ui/panels/navigation.js');
const { showDataTables } = await import('../js/ui/panels/schema-recovery.js');
const { showSettings } = await import('../js/ui/panels/settings.js');
const { showFileInfo } = await import('../js/ui/panels/file.js');
const { queryFunctionsFast } = await import('../js/ui/explorer-index.js');
const { investigationServiceFor } = await import('../js/analysis/investigation-service.js');
const { showCandidates, showOverview } = await import('../js/ui/panels/investigation.js');

// T5-02: investigation-report reasonText must never emit "[object Object]"
test('T5-02: investigation-report formats structured reason.detail objects without [object Object]', () => {
  const app = {
    store: { get: (k) => ({ fileInfo: { name: 'app.bin', size: 16, format: 'Mach-O', slices: [] }, sliceIndex: 0, architecture: 'arm64' })[k] },
    symbols: { nameAt: () => 'addGold', renames: new Map() },
    lastGoalContext: {
      goal: { id: 'money', ja: '所持金', en: 'Money' },
      pinpoint: {
        verdict: 'confirmed',
        top: {
          kind: 'function',
          addr: 0x1000n,
          name: 'addGold',
          reasons: [
            { code: 'string-ref', points: 10, kind: 'string', detail: { text: 'gold_balance' } },
            { code: 'numeric', points: 5, kind: 'op', detail: { mul: 2 } },
          ],
        },
      },
    },
  };
  const model = collectReport(app, { now: new Date('2026-01-01T00:00:00Z') });
  assert.equal(model.findings.length, 1);
  for (const r of model.findings[0].reasons) {
    assert.ok(!r.includes('[object Object]'), `Unexpected [object Object] in reason: ${r}`);
  }
  assert.ok(model.findings[0].reasons[0].includes('gold_balance'));
  assert.ok(!reportMarkdown(model).includes('[object Object]'));
  assert.ok(!reportHtml(model).includes('[object Object]'));
});

// T5-03: globals.js must not display "null か所から参照" when ensureProgram returns null
test('T5-03: showGlobals avoids rendering "null か所から参照" when program is unavailable', async () => {
  closeAllSheets();
  const dataRegion = { name: '__DATA.__data', section: '__data', exec: false, size: 64n, vmAddr: 0x2000n };
  const fileInfo = { name: 'x' };
  const app = {
    backend: { gen: 1 },
    store: { get: (k) => (k === 'regions' ? [dataRegion] : k === 'fileInfo' ? fileInfo : null) },
    symbols: { symbolList: () => [{ addr: 0x2008n, name: '_gScore' }] },
    ensureProgram: async () => null,
    goToAddress: () => {},
  };
  const sheet = showGlobals(app);
  await flushMicrotasks(8);
  const text = sheet.body.textContent;
  assert.ok(!text.includes('null か所から参照'), `Found literal null in globals UI: ${text}`);
  assert.ok(text.includes('参照数未集計') || text.includes('refs unavailable'));
  closeAllSheets();
});

// T5-04 & T5-05 & T5-10 & T5-12: search.js
test('T5-04: switching to unified search and submitting resets Stop button text to Find', async () => {
  closeAllSheets();
  let resolveSearch;
  const app = {
    store: {
      data: { currentRegion: { id: 'r1', name: '__text' }, searchKind: 'text', searchQuery: 'hp' },
      get(k) { return this.data[k]; },
      set(o) { Object.assign(this.data, o); },
    },
    analysisQueries: {
      snapshot: async () => ({ id: 's1' }),
      search: () => new Promise((r) => { resolveSearch = r; }),
    },
    functions: [{ name: 'getHP', addr: 0x1000n }],
  };
  showSearch(app);
  const sheetRoot = overlays.querySelector('.sheet');
  const input = sheetRoot.querySelector('input');
  const chips = sheetRoot.querySelector('.chips').children;
  const goBtn = sheetRoot.querySelector('.field').children[1];

  // Start async text search -> button becomes Stop
  goBtn.click();
  await flushMicrotasks(2);
  const stopLabel = goBtn.textContent;

  // Switch chip to unified (first chip) and press Enter
  chips[0].click();
  input.dispatch('keydown', { key: 'Enter' });
  await flushMicrotasks(4);

  assert.notEqual(goBtn.textContent, stopLabel, 'goBtn should not remain stuck on Stop');
  resolveSearch?.({ value: [], completeness: 'complete', page: { next: null } });
  closeAllSheets();
});

test('T5-05 (search.js & navigation.js): invalid hex/num pattern does not leave Searching status stuck', () => {
  closeAllSheets();
  const makeApp = () => ({
    store: {
      data: { currentRegion: { id: 'r1', name: '__text' }, searchKind: 'hex', searchQuery: 'ZZZ' },
      get(k) { return this.data[k]; },
      set(o) { Object.assign(this.data, o); },
    },
    backend: { cancelSearch: () => {}, search: () => Promise.resolve({ results: [] }) },
    analysisQueries: { snapshot: async () => ({}), search: async () => ({ value: [], page: { next: null } }) },
  });

  // search.js
  showSearch(makeApp());
  let sheetRoot = overlays.querySelector('.sheet');
  let status = sheetRoot.querySelector('.hint');
  let goBtn = sheetRoot.querySelector('.field').children[1];
  const beforeStatus = status.textContent;
  goBtn.click();
  assert.equal(status.textContent, beforeStatus, 'search.js should not leave Searching status on invalid hex');
  closeAllSheets();

  // navigation.js
  showNavSearch(makeApp());
  sheetRoot = overlays.querySelector('.sheet');
  status = sheetRoot.querySelector('.hint');
  goBtn = sheetRoot.querySelector('.field').children[1];
  const navBefore = status.textContent;
  goBtn.click();
  assert.equal(status.textContent, navBefore, 'navigation.js should not leave Searching status on invalid hex');
  closeAllSheets();
});

test('T5-10: unified search paginates results beyond 150 items', () => {
  closeAllSheets();
  const functions = Array.from({ length: 180 }, (_, i) => ({ name: `item_fn_${i}`, addr: BigInt(0x1000 + i * 4) }));
  const app = {
    store: {
      data: { currentRegion: { id: 'r1', name: '__text' }, searchKind: 'unified', searchQuery: 'item_fn_' },
      get(k) { return this.data[k]; },
      set(o) { Object.assign(this.data, o); },
    },
    functions,
  };
  showSearch(app);
  const sheetRoot = overlays.querySelector('.sheet');
  const goBtn = sheetRoot.querySelector('.field').children[1];
  const results = sheetRoot.querySelector('.list');
  goBtn.click();

  // First page: 150 rows + 1 "Show more" row
  assert.equal(results.children.length, 151);
  const moreRow = results.children[results.children.length - 1];
  moreRow.click();
  // Second page: all 180 rows rendered, "Show more" removed
  assert.equal(results.children.length, 180);
  closeAllSheets();
});

test('T5-12: search.js setMoreLoading toggles disabled class and aria-disabled on <li>', async () => {
  closeAllSheets();
  let pageCalls = 0;
  let resolvePage2;
  const page1Items = Array.from({ length: 150 }, (_, i) => ({ addr: BigInt(0x1000 + i * 4), text: `mov x0, #${i}` }));
  const app = {
    store: {
      data: { currentRegion: { id: 'r1', name: '__text' }, searchKind: 'asm', searchQuery: 'mov' },
      get(k) { return this.data[k]; },
      set(o) { Object.assign(this.data, o); },
    },
    analysisQueries: {
      snapshot: async () => ({ id: 's1' }),
      search: () => {
        pageCalls++;
        if (pageCalls === 1) return Promise.resolve({ value: page1Items, completeness: 'complete', page: { next: 150 } });
        return new Promise((r) => { resolvePage2 = r; });
      },
    },
  };
  showSearch(app);
  const sheetRoot = overlays.querySelector('.sheet');
  const goBtn = sheetRoot.querySelector('.field').children[1];
  const results = sheetRoot.querySelector('.list');
  goBtn.click();
  await flushMicrotasks(8);

  const moreRow = results.children[results.children.length - 1];
  moreRow.click();
  await flushMicrotasks(2);
  assert.equal(moreRow.classList.contains('disabled'), true);
  assert.equal(moreRow.getAttribute('aria-disabled'), 'true');
  assert.equal(moreRow.getAttribute('aria-busy'), 'true');

  resolvePage2({ value: [], completeness: 'complete', page: { next: null } });
  await flushMicrotasks(6);
  closeAllSheets();
});

// T5-06: schema-recovery shows partial/unsupported warning even when 0 schemas found
test('T5-06: showDataTables displays partial warning and status even when 0 schemas are found', async () => {
  closeAllSheets();
  const emptyPartial = [];
  emptyPartial.complete = false;
  emptyPartial.incompleteReason = 'program-index-truncated';
  const fileInfo = { name: 'bin' };
  const app = {
    backend: { gen: 1 },
    store: { get: (k) => (k === 'fileInfo' ? fileInfo : null) },
    ensureStrings: async () => [],
    ensureProgram: async () => null,
    schemas: null,
  };
  const sheet = showDataTables(app);
  await new Promise((r) => setTimeout(r, 20));
  const text = sheet.body.textContent;
  assert.ok(text.includes('partial') || text.includes('一部'), `Expected partial warning in empty schema result, got: ${text}`);
  closeAllSheets();
});

// T5-07: showStrings clears scanning status when targets empty or ensureStrings returns null
test('T5-07: showStrings clears scanning status when no target region or non-array collection', async () => {
  closeAllSheets();
  // Store.get returns the same object until the binary is actually replaced.
  const fileInfo = { name: 'bin' };
  const app1 = {
    store: { get: (k) => (k === 'fileInfo' ? fileInfo : k === 'regions' ? [] : null) },
    ensureStrings: async () => [],
  };
  showStrings(app1);
  await flushMicrotasks(8);
  let status = overlays.querySelector('.sheet').querySelector('.hint');
  assert.ok(!status.textContent.includes('探して') && !status.textContent.includes('Scanning'), `Stuck scanning status: ${status.textContent}`);
  closeAllSheets();

  const app2 = {
    store: { get: (k) => (k === 'fileInfo' ? fileInfo : k === 'regions' ? [{ id: 'r1', size: 16n, cstrings: true, section: '__cstring' }] : null) },
    ensureStrings: async () => null,
  };
  showStrings(app2);
  await flushMicrotasks(8);
  status = overlays.querySelector('.sheet').querySelector('.hint');
  assert.ok(!status.textContent.includes('探して') && !status.textContent.includes('Scanning'), `Stuck scanning status on null collection: ${status.textContent}`);
  closeAllSheets();
});

// T5-08: showXrefs restores "Show more" button on page 2 error
test('T5-08: showXrefs re-attaches "Show more" row when subsequent page fetch fails', async () => {
  closeAllSheets();
  let calls = 0;
  const app = {
    symbols: { functionAt: () => null },
    goToAddress: () => {},
    analysisQueries: {
      snapshot: async () => ({ id: 's1' }),
      xrefs: async () => {
        calls++;
        if (calls === 1) {
          return {
            value: [{ site: 0x1000n, kind: 'call' }],
            completeness: 'complete',
            page: { total: 2, next: 1 },
          };
        }
        throw new Error('transient-xref-error');
      },
    },
  };
  showXrefs(app, 0x2000n);
  await flushMicrotasks(8);
  const sheetRoot = overlays.querySelector('.sheet');
  const results = sheetRoot.querySelector('.list');
  assert.equal(results.children.length, 2, 'Expected 1 xref row + 1 Show more row');
  const moreRow = results.children[1];
  moreRow.click();
  await flushMicrotasks(8);
  assert.equal(results.children.length, 2, 'Show more row must be restored after page 2 error');
  closeAllSheets();
});

// T5-09: showSettings re-renders in place without stacking duplicate Settings sheets
test('T5-09: showSettings toggles update in place without stacking sheet history', () => {
  closeAllSheets();
  const prefs = { explain: false, noteStyle: 'ja', textSize: 'm' };
  const storeData = { theme: 'system', hexJoined: false };
  const app = {
    prefs,
    store: { get: (k) => storeData[k] },
    setExplain: (v) => { prefs.explain = v; },
    setNoteStyle: (v) => { prefs.noteStyle = v; },
    setTheme: (v) => { storeData.theme = v; },
    setTextSize: (v) => { prefs.textSize = v; },
    setHexJoined: (v) => { storeData.hexJoined = v; },
    setLanguage: () => {},
  };
  const sheet = showSettings(app);
  assert.equal(sheet.parent, null);
  assert.equal(overlays.querySelectorAll('.sheet').length, 1);

  // Tap Explain toggle twice
  sheet.body.querySelector('.tappable').click();
  assert.equal(prefs.explain, true);
  assert.equal(overlays.querySelectorAll('.sheet').length, 1, 'Must not stack a second Settings sheet');
  assert.equal(sheet.trail.hidden, true, 'Breadcrumb trail must stay hidden');

  sheet.body.querySelector('.tappable').click();
  assert.equal(prefs.explain, false);
  assert.equal(overlays.querySelectorAll('.sheet').length, 1);
  closeAllSheets();
});

// T5-11: showFileInfo handles missing app.symbols and missing regions without throwing
test('T5-11: showFileInfo tolerates null app.symbols and undefined regions', () => {
  closeAllSheets();
  const slice = {
    offset: 0n,
    info: {
      filetypeName: 'MH_EXECUTE',
      cpu: 'ARM64',
      cpuSub: 'ALL',
      magic: 'MH_MAGIC_64',
      flags: 0,
      ncmds: 0,
      sizeofcmds: 0,
      hasCodeSignature: false,
      dylibs: [],
    },
  };
  const app = {
    symbols: null,
    currentSlice: () => slice,
    store: {
      get: (k) => (k === 'fileInfo' ? { name: 'demo', size: 128, format: 'Mach-O', slices: [slice] } : undefined),
    },
  };
  assert.doesNotThrow(() => showFileInfo(app));
  assert.equal(overlays.querySelectorAll('.sheet').length, 1);
  closeAllSheets();
});

// T5-13: queryFunctionsFast marks complete=false when post-processed fallback is paginated
test('T5-13: queryFunctionsFast sets complete=false when fallback page.next is non-null', async () => {
  const app = {
    symbols: null,
    analysisQueries: {
      snapshot: async () => ({ id: 's1' }),
      functions: async () => ({
        value: [
          { address: 0x2000n, name: 'zeta' },
          { address: 0x1000n, name: 'alpha' },
        ],
        completeness: 'complete',
        page: { total: 5000, next: 2 },
      }),
    },
  };
  const res = await queryFunctionsFast(app, '', { sort: 'name', offset: 0, limit: 10 });
  assert.equal(res.complete, false, 'Must report complete=false when queryPage.next is non-null');
  assert.equal(res.items[0].name, 'alpha');
});

// T5-01: investigation.js showOverview goals resolution and deduplication
test('T5-01: investigation.js showOverview resolves report.goals (pinned/best)', async () => {
  const fs = await import('node:fs');
  const invSrc = fs.readFileSync(new URL('../js/ui/panels/investigation.js', import.meta.url), 'utf8');
  assert.match(invSrc, /const pin = item\?\.pinned \?\? item;/, 'T5-01 must unwrap item.pinned');
  assert.match(invSrc, /top\?\.addr \?\? item\?\.best\?\.addr/, 'T5-01 must fall back to item.best.addr');
  assert.equal(typeof showOverview, 'function');
});

test('T5-14: candidate sheet rejects invalid addresses and formats navigable addresses', async (t) => {
  closeAllSheets();
  t.after(closeAllSheets);
  const opened = [];
  const address = 0x12345n;
  const app = {
    backend: { gen: 1 },
    symbols: { nameAt: (addr) => addr === address ? 'renderScore' : null },
    goToFunction: (addr) => opened.push(addr),
  };
  investigationServiceFor(app).investigate = async () => ({
    completeness: { complete: true, reasons: [] },
    ranked: {
      candidates: [
        null,
        {},
        { addr: null },
        { addr: '' },
        { addr: 'unknown' },
        { addr: address.toString(10) },
      ],
    },
  });
  const sheet = showCandidates(app, { en: 'Score', ja: 'スコア', text: 'score' });
  await flushMicrotasks(8);

  const rows = sheet.body.querySelectorAll('.tappable');
  assert.equal(rows.length, 1, 'Only the navigable address should produce a row');
  assert.match(rows[0].textContent, /#1 renderScore/);
  assert.equal(rows[0].querySelector('.sub')?.textContent, '0x00012345');
  assert.deepEqual(opened, []);
  rows[0].click();
  assert.deepEqual(opened, [address]);
});

test('T5-15: a capped structural-lead sample is disclosed without a resume action', async (t) => {
  closeAllSheets();
  t.after(closeAllSheets);
  const app = {
    backend: { gen: 1 },
    symbols: { nameAt: () => null },
    goToFunction: () => {},
  };
  const service = investigationServiceFor(app);
  const lead = { addr: 0x4000n, structuralOnly: true, reasons: [], completeness: 'complete', missing: [] };
  const render = async (completeness, leadSampling) => {
    closeAllSheets();
    service.investigate = async () => ({
      completeness,
      leadSampling,
      ranked: { candidates: [lead], leadSampling },
    });
    const sheet = showCandidates(app, { en: 'Score', ja: 'スコア', text: 'score' });
    await flushMicrotasks(8);
    return sheet;
  };

  const capped = { capped: true, reason: 'increase-shapes-capped', limit: { fields: 8, sitesPerField: 8 } };
  const sheet = await render({ complete: true, reasons: [] }, capped);
  const notices = sheet.body.querySelectorAll('.ui-status-notice');
  assert.equal(notices.length, 1, 'the bounded lead sample is still disclosed');
  assert.match(notices[0].textContent, /increase-shapes-capped/);
  assert.equal(sheet.body.querySelectorAll('.ui-status-action').length, 0,
    'more scanning cannot lift the lead cap, so no Continue action is offered');
  assert.equal(sheet.body.querySelectorAll('.tappable').length, 1, 'the sampled lead stays navigable');

  // Control: a resumable partial scan still offers the action beside the note.
  const partial = await render({ complete: false, reasons: ['strings-partial'] }, capped);
  assert.equal(partial.body.querySelectorAll('.ui-status-action').length, 1);
  assert.equal(partial.body.querySelectorAll('.ui-status-notice').length, 2);
});

test('REG-STATE-KEY-NOTE: a search says that its stored-value hints were cut, with and without candidates', async (t) => {
  closeAllSheets();
  t.after(closeAllSheets);
  const app = { backend: { gen: 1 }, symbols: { nameAt: () => null }, goToFunction: () => {} };
  const show = async (candidates, notes) => {
    closeAllSheets();
    investigationServiceFor(app).investigate = async () => ({
      completeness: { complete: true, reasons: [] }, ranked: { candidates, notes, total: candidates.length },
    });
    const sheet = showCandidates(app, { en: 'Score', ja: 'スコア', text: 'score' });
    await flushMicrotasks(8);
    return sheet.body.textContent;
  };
  const partial = /保存値からの手がかりは一部のみ|Stored-value hints are partial/;
  const failed = /保存値からの手がかりは取得できず|Stored-value hints unavailable/;
  for (const candidates of [[], [{ addr: 0x4000n, reasons: [] }]]) {
    assert.match(await show(candidates, ['state-keys-partial']), partial);
    assert.match(await show(candidates, ['state-keys-failed']), failed);
    assert.doesNotMatch(await show(candidates, []), /保存値|Stored-value/);
  }
});

test('REG-GLOBAL-SLOTS: Globals resolves exact initial values without reordering or changing reference coverage', async () => {
  const { buildObjcImage } = await import('./helpers/objc-macho-image.mjs');
  const { bytes, address } = buildObjcImage({ mutate(fixups, _, slot) {
    fixups.set(slot.superLocal, { bind: 3 });
    fixups.set(slot.superMeta, { bind: 3, addend: 1 });
  } });
  // Repurpose the fixture's two superrefs as a GOT with a direct import
  // followed by a bind with an addend, which must stay unnamed.
  const at = Buffer.from(bytes).indexOf('__objc_superrefs');
  assert.ok(at > 0);
  bytes.fill(0, at, at + 16);
  bytes.set(new TextEncoder().encode('__got'), at);
  const file = new Blob([bytes]);
  const addresses = [address.cfUtf16, address.nsString, address.superLocal, address.superMeta];
  const counts = new Map(addresses.map((addr, i) => [String(addr), { addr, refs: 20 - i, region: 'data' }]));
  const app = {
    backend: { gen: 1, file },
    store: new Map([['sliceIndex', 0], ['regions', []]]),
    ensureProgram: async () => ({ globalReferenceStats: { counts, complete: false, reason: 'partial-test' } }),
  };
  closeAllSheets();
  const sheet = showGlobals(app);
  try {
    for (let i = 0; i < 100 && !sheet.body.textContent.includes('_NSNotAClass'); i++) {
      await new Promise(resolve => setTimeout(resolve, 5));
    }
    const text = sheet.body.textContent;
    assert.match(text, /設定😀[\s\S]*NSString[\s\S]*_NSNotAClass[\s\S]*off_100004128/);
    assert.match(text, /partial-test/);
    assert.equal(counts.get(String(address.cfUtf16)).refs, 20);
  } finally { closeAllSheets(); }
});

test('REG-GLOBAL-INITIAL-ID: a named, proven CFString keeps its symbol, including when the reference index is unavailable', async () => {
  const { buildObjcImage } = await import('./helpers/objc-macho-image.mjs');
  const { bytes, address } = buildObjcImage();
  const file = new Blob([bytes]);
  const name = '_named_text';
  const region = { name: '__DATA.__cfstring', section:'__cfstring', read:true, vmAddr:address.cfUtf16, size:32n };
  for (const program of [null, {globalReferenceStats:{counts:new Map(),complete:true}}]) {
    closeAllSheets();
    const app = {
      backend:{file, gen:1}, store:new Map([['regions',[region]],['sliceIndex',0]]),
      symbols:{symbolList:() => [{addr:address.cfUtf16,name}]}, ensureProgram:async () => program,
    };
    const sheet = showGlobals(app);
    try {
      for (let i=0; i<100 && !sheet.body.textContent.includes('設定😀'); i++) await new Promise(resolve => setTimeout(resolve,5));
      const text=sheet.body.textContent;
      assert.match(text, /named_text[\s\S]*(?:初期値|Initial value)[：:]\s*@"設定😀"/i);
    } finally { closeAllSheets(); }
  }
});

test('REG-GLOBAL-INITIAL-ID: ordinary adjacent data symbols have explicit unknown initial values, not pointer-sized guesses', async () => {
  const region={name:'.data',section:'.data',read:true,write:true,vmAddr:0x4000n,size:8n};
  const symbols={symbolList:()=>[{addr:0x4000n,name:'firstByte'},{addr:0x4001n,name:'secondByte'}]};
  const sheet=showGlobals({backend:{gen:1},store:new Map([['regions',[region]],['sliceIndex',0]]),symbols,ensureProgram:async()=>null});
  try {
    await flushMicrotasks(8);
    assert.match(sheet.body.textContent, /firstByte[\s\S]*?(?:初期値：不明|Initial value: unknown)[\s\S]*?secondByte[\s\S]*?(?:初期値：不明|Initial value: unknown)/i);
  } finally { closeAllSheets(); }
});

test('REG-GLOBAL-INITIAL-ID: compiler-built int32 ELF has original file and zero-fill values, not live values', async () => {
  // Fixture source (integers.c), clang 18.1.3, GNU ld:
  // int sunCount=37, debt=-9, cloudyCount; int main(void){return sunCount++ + debt - cloudyCount;}
  // clang -g -gdwarf-5 -O0 -fdebug-compilation-dir=. -fno-pic -fno-pie -nostdlib -static -Wl,-e,main,--build-id=none integers.c -o static.elf
  // gzip -nc static.elf > global-initial-i32.elf.gz
  const {gunzipSync} = await import('node:zlib');
  const {readFileSync} = await import('node:fs');
  const {parseELF} = await import('../js/binary/elf.js');
  const {describeBinaryImage} = await import('../js/platform/describe.js');
  const {analysisFromBinaryImage} = await import('../js/platform/analysis-result.js');
  const {SymbolIndex} = await import('../js/symbols.js');
  const bytes = gunzipSync(readFileSync(new URL('./fixtures/global-initial-i32.elf.gz', import.meta.url)));
  const probe = async (adjust) => {
    const image = parseELF(bytes);
    const debug = Object.fromEntries(image.sections.filter(s => s.name.startsWith('.debug_')).map(s => [
      s.name.slice(1), bytes.subarray(Number(s.fileOffset), Number(s.fileOffset+s.fileSize))]));
    adjust?.(image, debug);
    const slice = describeBinaryImage(image).slices[0];
    const symbols = new SymbolIndex(analysisFromBinaryImage(image,{dwarfSections:debug}));
    const sheet = showGlobals({
      backend:{gen:1,file:new Blob([bytes])}, currentSlice:()=>slice, symbols,
      store:new Map([['regions',slice.regions],['sliceIndex',0]]), ensureProgram:async()=>null
    });
    try {
      for (let i=0; i<100 && !/(?:初期値|Initial value)/i.test(sheet.body.textContent); i++) await new Promise(resolve => setTimeout(resolve,5));
      return sheet.body.textContent;
    } finally {closeAllSheets();}
  };
  const value=(name,expected)=>new RegExp(name+'0x[0-9a-f]+[^·]*·[^·]*·\\s*(?:初期値|Initial value)[：:]\\s*'+expected+'(?=\\s*·)', 'i');
  const fixed=await probe();
  for(const [name,n] of [['sunCount','37'],['debt','-9'],['cloudyCount','0']]) assert.match(fixed,value(name,n));
  for(const adjust of [
    image=>{image.metadata.staticLoadHeaders=false;},
    image=>{image.relocations.push({address:0n});},
    image=>{image.metadata.elfMetadata.complete=false;},
    (image,dbg)=>{delete dbg.debug_addr;},
    image=>{image.symbols.find(s=>s.name==='sunCount').size=1n;},
  ]) assert.match(await probe(adjust),value('sunCount','(?:不明|unknown)'));
});
