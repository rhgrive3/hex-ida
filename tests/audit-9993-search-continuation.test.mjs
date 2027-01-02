import test from 'node:test';
import assert from 'node:assert/strict';
import { createMultiRegionSearchPager, showSearch, unifiedSearch } from '../js/ui/panels/search.js';
import { lang, setLang, t } from '../js/i18n.js';
import { closeAllSheets } from '../js/ui.js';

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
    removeAttribute(k) { this.attributes.delete(k); }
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
  const more = body.querySelectorAll('.tappable').find(b=>b.textContent===t('search.more'));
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

// Frozen audit row 387. Synthetic names only: no document, backend or network.
test('#9993 387: signed label captions keep their sign before the prefix', () => {
  const fields = [-42, '-17', 0, 17, null].map((offset, i) => ({name:'orchard_' + i, offset}));
  const rows = unifiedSearch({fields}, 'orchard').items;
  assert.deepEqual(fields.map(f => rows.find(r => r.name === f.name)?.sub),
    ['-0x2a', '-0x11', '+0x0', '+0x11', '']);
});

function openOrchardList(ctx, multi = false, snapshot = async () => ({}), initial = {}) {
  closeAllSheets();
  const {body} = installFakeDom();
  const region = {id:'orchard', name:'Orchard', size:64n};
  const regions = multi ? [region, {id:'herbs', name:'Herbs', size:64n}] : [region];
  const state = {currentRegion:region, regions, searchScope:multi ? 'all' : 'current', searchKind:'text', searchQuery:'orchard', ...initial};
  const calls = [];
  showSearch({
    fields:[],
    store:{get:k => state[k], set:p => Object.assign(state, p)},
    analysisQueries:{
      snapshot,
      search:(_s, {regionId, kind}, {offset}, {onProgress, signal}) => new Promise((resolve, reject) => {
        calls.push({regionId, kind, offset, onProgress, signal, reject, respond(names, next = null, completeness = 'complete', page = {}, reason = null) {
          resolve({value:names.map(text => typeof text === 'string' ? {text} : text), completeness, status:{completeness, reason}, page:{...page, next}});
        }});
      }),
    },
  });
  ctx.after(() => closeAllSheets());
  const go = body.querySelector('.field').querySelector('button');
  const more = () => body.querySelectorAll('.tappable').find(b => b.textContent === t('search.more'));
  const hint = (key, n) => body.querySelectorAll('.hint').some(b => b.textContent === t(key, {n}));
  const flush = () => new Promise(resolve => setImmediate(resolve));
  const scope = key => body.querySelectorAll('button').find(b => b.dataset.scope === key);
  const status = () => body.querySelectorAll('.hint').map(n => n.textContent).filter(Boolean).at(-1);
  const kind = key => {
    const label = key === 'unified' ? (lang() === 'ja' ? 'すべて' : 'All') : t('search.kind.' + key);
    return body.querySelectorAll('button').find(b => b.textContent === label);
  };
  return {body, calls, go, more, hint, scope, kind, status, flush};
}

test('#9993 387: stop reports accumulated rows, not progress hits, and a fresh run starts at zero', async ctx => {
  const {calls, go, more, hint, flush} = openOrchardList(ctx);
  go.click(); await flush();
  calls[0].respond(['orchard apple', 'orchard pear'], 2); await flush();
  more().click(); await flush();
  calls[1].respond(['orchard kiwi', 'orchard mango', 'orchard lime'], 5); await flush();
  more().click(); await flush();
  assert.deepEqual(calls.map(c => c.offset), [0,2,5]);
  calls[2].onProgress({done:2, all:10, hits:99});
  go.click();
  assert.ok(hint('search.stopped', 5));
  go.click(); await flush();
  calls[2].respond(['orchard stale']); await flush();
  assert.equal(go.textContent, t('btn.stop'));
  go.click(); assert.ok(hint('search.stopped', 0));
  calls[3].respond([]); await flush();
  assert.ok(hint('search.stopped', 0));
});

test('#9993 387: late final page after stop remains available for a single retry', async ctx => {
  const {body, calls, go, more, hint, flush} = openOrchardList(ctx);
  go.click(); await flush();
  calls[0].respond(['orchard peach'], 1); await flush();
  more().click(); await flush();
  go.click();
  calls[1].respond(['orchard stale']); await flush();
  assert.ok(hint('search.stopped', 1));
  assert.equal(body.textContent.includes('orchard stale'), false);
  assert.ok(more(), 'a stopped last page must not remove the retry control');
  more().click(); await flush();
  assert.deepEqual(calls.map(c => c.offset), [0,1,1]);
  calls[2].respond(['orchard pear']); await flush();
  assert.equal(body.textContent.includes('orchard stale'), false);
  assert.ok(hint('search.count', 2));
  assert.equal(body.textContent.split('orchard pear').length - 1, 1);
  assert.equal(more(), undefined);
});

test('#9993 387: aborted loading on a later page replaces the progress hint with retained count', async ctx => {
  const {calls, go, more, hint, flush} = openOrchardList(ctx);
  go.click(); await flush();
  calls[0].respond(['orchard plum'], 1); await flush();
  more().click(); await flush();
  calls[1].onProgress({done:2, all:10, hits:99});
  assert.ok(hint('search.searchingN', 99));
  calls[1].reject(Object.assign(new Error('cancelled'), {name:'AbortError'})); await flush();
  assert.ok(hint('search.stopped', 1));
  assert.equal(go.textContent, t('btn.find'));
  assert.ok(more());
});

for (const outcome of ['resolve', 'reject']) {
  test(`#9993 387: Stop then resume a middle page after late ${outcome} without skipped or duplicate rows`, async ctx => {
    const {body, calls, go, more, hint, flush} = openOrchardList(ctx);
    go.click(); await flush();
    calls[0].respond(['orchard apple', 'orchard lime'], 2); await flush();
    const loadingButton = more();
    loadingButton.click(); loadingButton.click(); await flush();
    assert.equal(calls.length, 2);
    assert.equal(loadingButton.getAttribute('aria-busy'), 'true');
    go.click();
    calls[1].onProgress({done:5, all:10, hits:42});
    if (outcome === 'resolve') calls[1].respond(['orchard stale'], 3);
    else calls[1].reject(Object.assign(new Error('cancelled'), {name:'AbortError'}));
    await flush();
    assert.ok(hint('search.stopped', 2));
    assert.equal(go.textContent, t('btn.find'));
    assert.equal(more().getAttribute('aria-busy'), 'false');
    assert.equal(more().getAttribute('aria-disabled'), 'false');
    more().click(); await flush();
    assert.deepEqual(calls.map(c => c.offset), [0,2,2]);
    calls[2].respond(['orchard kiwi'], 3); await flush();
    assert.ok(hint('search.count', 3));
    more().click(); await flush();
    assert.deepEqual(calls.map(c => c.offset), [0,2,2,3]);
    calls[3].respond(['orchard peach']); await flush();
    assert.ok(hint('search.count', 4));
    assert.equal(go.textContent, t('btn.find'));
    assert.equal(more(), undefined);
    assert.equal(body.textContent.includes('orchard stale'), false);
    for (const name of ['apple', 'lime', 'kiwi', 'peach']) {
      assert.equal(body.textContent.split('orchard ' + name).length - 1, 1, name);
    }
  });
}

test('#9993 387: a page spanning two lists keeps the first list tail through repeated stops', async ctx => {
  const {body, calls, go, more, hint, flush} = openOrchardList(ctx, true);
  go.click(); await flush();
  calls[0].respond(Array.from({length:1000}, (_, n) => 'orchard apple ' + n), 1000);
  await flush();
  for (let remaining = 850; remaining > 0; remaining -= 150) {
    const label = t('search.showMore', {n:Math.min(remaining, 150)});
    const button = body.querySelectorAll('.tappable').find(b => b.textContent === label);
    assert.ok(button, label);
    button.click();
  }
  assert.equal(calls.length, 1);
  more().click(); await flush();
  calls[1].respond(['orchard pear']); await flush();
  assert.equal(calls[2].regionId, 'herbs');
  for (const n of [2,3]) {
    go.click();
    if (n === 2) calls[n].respond(['orchard stale']);
    else calls[n].reject(Object.assign(new Error('cancelled'), {name:'AbortError'}));
    await flush();
    assert.ok(hint('search.stopped', 1000));
    assert.equal(body.textContent.includes('orchard pear'), false);
    assert.equal(body.textContent.includes('orchard stale'), false);
    assert.ok(more());
    more().click(); await flush();
  }
  assert.deepEqual(calls.map(c => [c.regionId, c.offset]), [
    ['orchard', 0], ['orchard', 1000], ['herbs', 0], ['herbs', 0], ['herbs', 0],
  ]);
  calls[4].respond(['orchard basil']); await flush();
  assert.ok(hint('search.count', 1002));
  const labels = body.textContent;
  assert.equal(labels.split('orchard pear').length - 1, 1);
  assert.equal(labels.split('orchard basil').length - 1, 1);
  assert.ok(labels.indexOf('orchard pear') < labels.indexOf('orchard basil'));
  assert.equal(labels.includes('orchard stale'), false);
  assert.equal(more(), undefined);
});

test('#9993 387: resumed region pages remain bounded and drain the overflow once', async () => {
  const rows = [Array.from({length:500}, (_, i) => ({ id:i })),
                Array.from({length:1000}, (_, i) => ({ id:i + 500 }))];
  const controller = new AbortController();
  let attempts = 0;
  const queries = {
    async search(_snapshot, { regionId }, { offset, limit }) {
      assert.equal(limit, 1000);
      assert.equal(offset, 0);
      if (regionId === 1 && ++attempts === 1) controller.abort();
      return { value: rows[regionId], completeness: 'complete', page: { next: null } };
    },
  };
  const pager = createMultiRegionSearchPager(queries, {}, [
    { id:0, name:'first' }, { id:1, name:'second' },
  ], {});
  await assert.rejects(pager.next({ signal:controller.signal }), { name:'AbortError' });
  assert.equal(pager.hasMore, true);
  const first = await pager.next();
  assert.equal(first.done, false);
  assert.equal(first.value.length, 1000);
  assert.deepEqual(first.value.map(row => row.id), Array.from({length:1000}, (_, i) => i));
  assert.equal(pager.hasMore, true);
  await assert.rejects(pager.next({ signal:controller.signal }), { name:'AbortError' });
  const second = await pager.next();
  assert.equal(second.done, true);
  assert.deepEqual(second.value.map(row => row.id), Array.from({length:500}, (_, i) => 1000 + i));
  assert.ok(second.value.every(row => row.regionName === 'second'));
  assert.equal(pager.hasMore, false);
  assert.deepEqual(await pager.next(), { value:[], completeness:'complete', done:true });
  assert.equal(attempts, 2);
});

for (const locale of ['ja_JP', 'en-US']) {
  test(`#9993: scope changes retire late searches in both directions (${locale})`, async ctx => {
    const previous = lang(); ctx.after(() => setLang(previous)); setLang(locale);
    for (const next of ['all', 'current']) {
      const {body, calls, go, scope, status, flush} = openOrchardList(ctx, true);
      if (next === 'all') scope('current').click();
      go.click(); await flush();
      scope(next).click();
      assert.equal(calls[0].signal.aborted, true);
      assert.equal(go.textContent, t('btn.find'));
      assert.equal(body.querySelector('input').value, 'orchard');
      go.click(); await flush();
      calls[1].respond([]); await flush();
      if (next === 'all') { calls[2].respond([]); await flush(); }
      const target = next === 'all' ? scope('all').textContent : 'Orchard';
      assert.equal(status(), t('search.none', {region:target}));
      calls[0].onProgress({done:1, all:2, hits:20});
      calls[0].respond(['orchard stale']); await flush();
      assert.deepEqual(calls.map(c => c.regionId), next === 'all' ? ['orchard','orchard','herbs'] : ['orchard','orchard']);
      assert.equal(status(), t('search.none', {region:target}));
      assert.equal(body.textContent.includes('orchard stale'), false);
    }
  });

  test(`#9993: changing scope after Stop drops only the obsolete continuation (${locale})`, async ctx => {
    const previous = lang(); ctx.after(() => setLang(previous)); setLang(locale);
    const {body, calls, go, scope, more, hint, flush} = openOrchardList(ctx, true);
    scope('current').click(); go.click(); await flush();
    calls[0].respond(['orchard old'], 1); await flush();
    const oldMore = more();
    oldMore.click(); await flush(); go.click();
    assert.ok(hint('search.stopped', 1));
    scope('all').click();
    assert.equal(oldMore.isConnected, false);
    assert.equal(body.textContent.includes('orchard old'), false);
    go.click(); await flush();
    calls[2].respond([]); await flush();
    calls[3].respond(['orchard new']); await flush();
    calls[1].respond(['orchard stale']); await flush();
    oldMore.click(); await flush();
    scope('all').click();
    assert.deepEqual(calls.map(c => c.offset), [0,1,0,0]);
    assert.ok(hint('search.count', 1));
    assert.equal(body.textContent.split('orchard new').length-1, 1);
    assert.equal(body.textContent.includes('orchard stale'), false);
    assert.equal(more(), undefined);
  });

  test(`#9993: unsupported lists never claim a complete empty search (${locale})`, async ctx => {
    const previous = lang(); ctx.after(() => setLang(previous)); setLang(locale);
    const {body, calls, go, scope, status, flush} = openOrchardList(ctx, true);
    const none = t('search.none', {region:scope('all').textContent});
    const unsupported = lang() === 'ja' ? /検索に対応していません/ : /Search is not supported/;
    const mixed = lang() === 'ja' ? /一部の領域/ : /Some regions/;
    const run = async (first, second, rows = []) => {
      go.click(); await flush();
      calls.at(-1).respond([], null, first); await flush();
      calls.at(-1).respond(rows, null, second); await flush();
      return status();
    };
    assert.equal(await run('complete', 'complete'), none);
    assert.match(await run('unsupported', 'unsupported'), unsupported);
    assert.match(await run('unsupported', 'complete'), mixed);
    assert.match(await run('complete', 'unsupported'), mixed);
    assert.notEqual(await run('complete', 'partial'), none);
    const found = await run('unsupported', 'complete', ['orchard basil']);
    assert.match(found, mixed);
    assert.ok(found.startsWith(t('search.count', {n:1})));
    assert.ok(body.textContent.includes('orchard basil'));
    assert.equal(await run('complete', 'complete', ['orchard pear']), t('search.count', {n:1}));
  });

  test(`#9993: partial pages can continue; only a confirmed terminal cap says first N (${locale})`, async ctx => {
    const previous = lang(); ctx.after(() => setLang(previous)); setLang(locale);
    const {body, calls, go, more, status, flush} = openOrchardList(ctx);
    const ja = lang() === 'ja';
    const count = n => t('search.count', {n});
    const unfinished = ja ? '（検索は未完了）' : ' (search incomplete)';
    const continueHint = ja ? '（検索は未完了・続行できます）' : ' (search incomplete; you can continue)';
    const rows = ['orchard pear', 'orchard plum'];
    go.click(); await flush();
    calls[0].respond(rows, 2, 'partial'); await flush();
    assert.equal(status(), count(2) + continueHint);
    more().click(); await flush();
    calls[1].respond(['orchard lime']); await flush();
    assert.equal(status(), count(3) + unfinished);
    assert.equal(more(), undefined);
    assert.equal(body.querySelector('.list').children.length, 3);
    go.click(); await flush();
    calls[2].respond(rows, 2, 'truncated', {}, 'search-result-cap'); await flush();
    assert.equal(status(), count(2) + continueHint);
    more().click(); await flush();
    calls[3].respond(['orchard lime'], null, 'truncated', {}, 'search-result-cap'); await flush();
    assert.equal(status(), count(3) + t('search.capped', {n:3}));
    assert.equal(more(), undefined);
    go.click(); await flush();
    calls[4].respond(rows, null, 'partial', {}, 'cancelled'); await flush();
    assert.equal(status(), count(2) + unfinished);
    assert.deepEqual(calls.map(c => c.offset), [0,2,0,2,0]);
  });

  test(`#9993: unsupported continuation keeps earlier matches, not a fabricated limit (${locale})`, async ctx => {
    const previous = lang(); ctx.after(() => setLang(previous)); setLang(locale);
    const {body, calls, go, more, status, flush} = openOrchardList(ctx);
    go.click(); await flush();
    calls[0].respond(['orchard pear','orchard plum'], 2); await flush();
    more().click(); await flush();
    calls[1].respond([], null, 'unsupported'); await flush();
    assert.equal(status(), t('search.count', {n:2}) + (lang() === 'ja'
      ? '（続きの検索は非対応）' : '. Further search is not supported.'));
    assert.equal(more(), undefined);
    assert.deepEqual(calls.map(c => c.offset), [0,2]);
    assert.deepEqual(body.querySelectorAll('.sub').map(n => n.textContent), ['orchard pear','orchard plum']);
  });

  test(`#9993: unsupported and incomplete lists retain both warnings, not a global cap (${locale})`, async ctx => {
    const previous = lang(); ctx.after(() => setLang(previous)); setLang(locale);
    const {calls, go, status, flush} = openOrchardList(ctx, true);
    const ja = lang() === 'ja';
    const rows = ['orchard pear','orchard plum'];
    for (const names of [[],rows]) {
      for (const left of [true,false]) {
        go.click(); await flush();
        calls.at(-1).respond(left ? names : [], null, left ? 'partial' : 'unsupported'); await flush();
        calls.at(-1).respond(left ? [] : names, null, left ? 'unsupported' : 'partial'); await flush();
        assert.match(status(), ja ? /検索は未完了/ : /search incomplete/i);
        assert.match(status(), ja ? /一部の領域は検索非対応/ : /Some regions do not support search/);
        if (names.length) assert.ok(status().startsWith(t('search.count', {n:2})));
      }
    }
    go.click(); await flush();
    calls.at(-1).respond(rows, null, 'truncated', {}, 'search-result-cap'); await flush();
    calls.at(-1).respond(['orchard lime']); await flush();
    assert.equal(status(), t('search.count',{n:3}) + (ja
      ? '（一部の領域で件数上限に到達）' : ' (result limit reached in some regions)'));
  });
}

for (const locale of ['ja_JP', 'en-US']) {
  test(`#9993: switching search kind retires old progress, matches and pagination (${locale})`, async ctx => {
    const previous = lang(); ctx.after(() => setLang(previous)); setLang(locale);
    for (const [from, to] of [['text','asm'], ['asm','text'], ['text','unified'], ['asm','unified']]) {
      const {body, calls, go, kind, more, status, flush} = openOrchardList(ctx);
      assert.equal(status(), t('search.help.text', {region:'Orchard'}));
      kind(from).click(); go.click(); await flush();
      assert.equal(calls[0].kind, from);
      kind(to).click();
      const help = status();
      assert.equal(calls[0].signal.aborted, true);
      assert.equal(go.textContent, t('btn.find'));
      assert.equal(body.querySelector('input').value, 'orchard');
      calls[0].onProgress({done:1, all:3, hits:88});
      assert.equal(status(), help);
      if (to !== 'unified') {
        go.click(); await flush();
        assert.equal(calls[1].kind, to);
        calls[1].respond(['orchard fresh']); await flush();
      }
      calls[0].respond(['orchard stale'], 1); await flush();
      kind(to).click();
      assert.equal(status(), to === 'unified' ? help : t('search.count', {n:1}));
      assert.equal(body.textContent.includes('orchard stale'), false);
      assert.equal(body.textContent.includes('orchard fresh'), to !== 'unified');
      assert.equal(more(), undefined);
    }
  });
}

test('#9993: a late snapshot after a selection change never starts a stale search', async ctx => {
  for (const field of ['kind', 'scope']) {
    let finish;
    const {calls, go, scope, kind, flush} = openOrchardList(ctx, true, () => new Promise(resolve => { finish = resolve; }));
    // A single-list request must not rely on the multi-list pager's early abort.
    scope('current').click();
    go.click(); await flush();
    if (field === 'kind') kind('asm').click();
    else scope('all').click();
    finish({}); await flush();
    assert.equal(calls.length, 0, field);
    assert.equal(go.textContent, t('btn.find'));
  }
});

for (const locale of ['ja_JP', 'en-US']) {
  test(`#9993: only buffered rows promise a count; the 1001st row can be stopped and retried (${locale})`, async ctx => {
    const previous = lang(); ctx.after(() => setLang(previous)); setLang(locale);
    const {body, calls, go, more, hint, status, flush} = openOrchardList(ctx);
    const entries = () => Array.from(body.querySelector('.list').querySelectorAll('.tappable'));
    const names = Array.from({length:1001}, (_, i) => 'orchard ' + String(i).padStart(4, '0'));
    go.click(); await flush();
    calls[0].respond([]); await flush();
    assert.equal(status(), t('search.none', {region:'Orchard'}));
    assert.equal(entries().length, 0);
    go.click(); await flush();
    calls[1].respond(names.slice(0, 1000), 1000, 'complete', {total:1001}); await flush();
    for (let shown = 150; shown < 1000; shown += 150) {
      const list = entries();
      assert.equal(list.length, shown + 1);
      assert.equal(list.at(-1).textContent, t('search.showMore', {n:Math.min(150, 1000-shown)}));
      assert.equal(calls.length, 2);
      list.at(-1).click();
    }
    assert.ok(hint('search.count', 1000));
    assert.equal(entries().length, 1001);
    assert.equal(entries().at(-1).textContent, t('search.more'));
    more().click(); await flush();
    assert.equal(entries().at(-1).textContent, t('status.loading'));
    go.click();
    calls[2].respond(['orchard stale']); await flush();
    assert.ok(hint('search.stopped', 1000));
    assert.equal(entries().at(-1).textContent, t('search.more'));
    more().click(); await flush();
    calls[3].respond(names.slice(1000), null, 'complete', {total:1001}); await flush();
    assert.deepEqual(calls.map(c => c.offset), [0,0,1000,1000]);
    assert.ok(hint('search.count', 1001));
    assert.deepEqual(entries().map(e => e.querySelector('.sub')?.textContent), names);
  });
}

test('#9993: region progress counts previous lists once across Stop, retry and partial completion', async ctx => {
  const {body, calls, go, more, hint, status, flush} = openOrchardList(ctx, true);
  go.click(); await flush();
  calls[0].respond(Array.from({length:1000}, (_, n) => 'orchard apple ' + n), 1000);
  await flush();
  for (let shown = 150; shown < 1000; shown += 150) body.querySelector('.list').children.at(-1).click();
  more().click(); await flush();
  const progress = (i, hits) => calls[i].onProgress({done:1, all:2, hits});
  progress(1, 1); assert.ok(hint('search.searchingN', 1000));
  progress(1, 1001); assert.ok(hint('search.searchingN', 1001));
  calls[1].respond(['orchard pear']); await flush();
  progress(2, 1); assert.ok(hint('search.searchingN', 1002));
  progress(1, 3000); assert.ok(hint('search.searchingN', 1002));
  go.click(); calls[2].respond(['orchard stale']); await flush();
  assert.ok(hint('search.stopped', 1000));
  more().click(); await flush();
  progress(3, 1); assert.ok(hint('search.searchingN', 1002));
  calls[3].respond(['orchard basil'], null, 'partial'); await flush();
  assert.deepEqual(calls.map(c => [c.regionId,c.offset]), [
    ['orchard',0], ['orchard',1000], ['herbs',0], ['herbs',0],
  ]);
  assert.equal(status(), t('search.count', {n:1002}) + (lang() === 'ja' ? '（検索は未完了）' : ' (search incomplete)'));
  assert.equal(body.querySelector('.list').children.length, 1002);
  assert.equal(body.textContent.includes('orchard stale'), false);
});

test('#9993: single-list progress has a retained floor, not a second copy of the previous page', async ctx => {
  const {calls, go, more, hint, flush} = openOrchardList(ctx);
  go.click(); await flush();
  calls[0].respond(['orchard pear','orchard cherry'], 2); await flush();
  more().click(); await flush();
  for (const [hits, n] of [[undefined,2],[0,2],[3,3]]) {
    calls[1].onProgress({done:1, all:2, hits});
    assert.ok(hint('search.searchingN', n));
  }
  calls[1].respond(['orchard plum']); await flush();
  assert.ok(hint('search.count', 3));
});

for (const locale of ['ja_JP','en-US']) {
  test(`#9993: scope captions identify actual targets, not missing or obsolete selections (${locale})`, async ctx => {
    const previous = lang(); ctx.after(() => setLang(previous)); setLang(locale);
    const open = initial => openOrchardList(ctx, true, undefined, initial);
    const legacy = open({searchScope:'obsolete'});
    assert.equal(legacy.scope('current').getAttribute('aria-pressed'), 'true');
    legacy.go.click(); await legacy.flush();
    legacy.calls[0].respond([]); await legacy.flush();
    assert.deepEqual(legacy.calls.map(c => c.regionId), ['orchard']);
    assert.equal(legacy.status(), t('search.none',{region:'Orchard'}));
    const missing = open({currentRegion:null,searchScope:'current'});
    const all = missing.scope('all');
    assert.equal(all.getAttribute('aria-pressed'), 'true');
    assert.equal(missing.scope('current').disabled, true);
    assert.equal(missing.status(), t('search.help.text',{region:all.textContent}));
    missing.go.click(); await missing.flush();
    missing.calls[0].respond([]); await missing.flush();
    missing.calls[1].respond([]); await missing.flush();
    assert.deepEqual(missing.calls.map(c => c.regionId), ['orchard','herbs']);
    assert.equal(missing.status(), t('search.none',{region:all.textContent}));
    const currentRegion = {id:'orchard',section:'Garden',size:64n};
    const fallback = open({currentRegion,regions:[]});
    fallback.go.click(); await fallback.flush();
    currentRegion.section = 'Later';
    fallback.calls[0].respond([]); await fallback.flush();
    assert.equal(fallback.status(), t('search.none',{region:'Garden'}));
    const unified = open({searchKind:'unified'});
    unified.go.click(); await unified.flush();
    assert.equal(unified.status(), lang() === 'ja' ? '見つかりませんでした。' : 'No matches found.');
    assert.equal(unified.calls.length, 0);
  });
}

test('REG-SEARCH-FOCUS: delayed sheet startup cannot take focus back from the continuation', async ctx => {
  ctx.mock.timers.enable({ apis:['setTimeout'] });
  const {calls, go, more, flush} = openOrchardList(ctx);
  go.click(); await flush();
  calls[0].respond(['orchard plum'], 1); await flush();
  const row = more();
  row.focus(); row.click(); await flush();
  assert.equal(calls.length, 2);
  ctx.mock.timers.tick(100);
  assert.equal(document.activeElement, row, 'keyboard control stays on the active continuation');
  calls[1].respond(['orchard pear']); await flush();
});

for (const locale of ['ja', 'en']) {
  test('#9993: the in-place Stop belongs only to the current continuation (' + locale + ')', async ctx => {
    const previous = lang(); ctx.after(() => setLang(previous)); setLang(locale);
    const {body, calls, go, more, hint, scope, flush} = openOrchardList(ctx);
    const localStop = () => body.querySelector('.search-page-stop');
    go.click(); await flush();
    assert.equal(localStop(), null);
    calls[0].respond(['orchard plum'], 1); await flush();
    const row = more();
    row.focus(); row.click(); row.click(); await flush();
    assert.equal(calls.length, 2);
    const stop = localStop();
    assert.equal(stop?.textContent, t('btn.stop'));
    assert.equal(document.activeElement, row);
    stop.focus(); stop.click();
    assert.equal(document.activeElement, row);
    assert.equal(localStop(), null);
    assert.equal(calls[1].signal.aborted, true);
    assert.ok(hint('search.stopped', 1));
    calls[1].respond(['orchard stale']); await flush();
    assert.equal(more(), row);
    assert.equal(document.activeElement, row);
    row.click(); await flush();
    const nextStop = localStop();
    assert.ok(nextStop && nextStop !== stop);
    stop.click();
    assert.equal(calls[2].signal.aborted, false);
    assert.equal(localStop(), nextStop);
    go.focus(); go.click();
    assert.equal(document.activeElement, go);
    assert.equal(localStop(), null);
    calls[2].reject(Object.assign(new Error('cancelled'), {name:'AbortError'})); await flush();
    more().click(); await flush();
    calls[3].respond(['orchard pear']); await flush();
    assert.equal(localStop(), null);
    assert.equal(more(), undefined);
    assert.deepEqual(calls.map(c => c.offset), [0, 1, 1, 1]);
    assert.ok(hint('search.count', 2));
    assert.equal(body.textContent.includes('orchard stale'), false);
    assert.equal(document.activeElement, go);
    go.click(); await flush(); calls[4].respond(['orchard leaf'], 1); await flush();
    more().click(); await flush();
    assert.ok(localStop());
    scope('all').click();
    assert.equal(localStop(), null);
    assert.equal(calls[5].signal.aborted, true);
    calls[5].respond(['orchard stale']); await flush();
    assert.equal(localStop(), null);
    assert.equal(body.textContent.includes('orchard stale'), false);
  });
}

test('REG-NUMERIC-SEARCH: a malformed input retires the previous hits and shows a persistent error', async ctx => {
  const {body, calls, go, status, flush} = openOrchardList(ctx, false, undefined, {
    searchKind:'num', searchQuery:'9999999', architecture:'arm64',
  });
  go.click(); await flush();
  calls[0].respond([{text:'old result',addr:0x1010n}]); await flush();
  assert.match(body.textContent, /old result/);
  assert.match(body.textContent, /0x00001010/);
  body.querySelector('input').value = '1.2.3';
  go.click(); await flush();
  assert.equal(status(), t('search.badNum'));
  assert.doesNotMatch(body.textContent, /old result/);
  assert.equal(calls.length, 1);
  body.querySelector('input').value = '-1.5';
  go.click(); await flush();
  assert.equal(calls.length, 2);
  calls[1].respond(['float result']); await flush();
  assert.match(body.textContent, /float result/);
  go.click(); await flush();
  const input = body.querySelector('input');
  input.value = 'bad number';
  input.dispatchEvent({ type:'input' });
  assert.equal(calls[2].signal.aborted, true);
  go.click(); calls[2].respond(['late result']); await flush();
  assert.doesNotMatch(body.textContent, /late result/);
  assert.equal(status(), t('search.badNum'));
});

test('REG-NARROW-SEARCH: each mode restores its own draft, without an implicit search', async ctx => {
  const {body,calls}=openOrchardList(ctx);
  const input=body.querySelector('input');
  const mode=key=>body.querySelectorAll('button').find(b=>b.textContent===t('search.kind.'+key)).click();
  mode('hex'); assert.equal(input.value,'');
  input.value='AA BB';
  mode('num'); assert.equal(input.value,'');
  input.value='42';
  mode('hex'); assert.equal(input.value,'AA BB');
  mode('text'); assert.equal(input.value,'orchard');
  mode('num'); assert.equal(input.value,'42');
  assert.equal(calls.length,0);
});

test('#10214: editing a text query retires its rows and an in-flight next page', async ctx => {
  const { body, calls, go, more, status, flush } = openOrchardList(ctx);
  const input = body.querySelector('input');
  const help = status();
  go.click(); await flush();
  calls[0].respond(['orchard first'], 1); await flush();
  const oldPage = more();
  oldPage.click(); await flush();
  input.value = 'garden';
  input.dispatchEvent({ type:'input' });
  assert.equal(calls[1].signal.aborted, true);
  assert.equal(go.textContent, t('btn.find'));
  assert.equal(oldPage.isConnected, false);
  assert.equal(status(), help);
  assert.doesNotMatch(body.textContent, /orchard first/);
  go.click(); await flush();
  calls[2].respond(['garden result']); await flush();
  calls[1].respond(['orchard late']); await flush();
  assert.match(body.textContent, /garden result/);
  assert.doesNotMatch(body.textContent, /orchard late/);
  input.value = '';
  input.dispatchEvent({ type:'input' });
  assert.doesNotMatch(body.textContent, /garden result/);
  assert.equal(status(), help);
});

test('#10214: clearing the navigation search drops late instruction matches', async ctx => {
  const { showSearch: openNavigationSearch } = await import('../js/ui/panels/navigation.js');
  closeAllSheets();
  const { body } = installFakeDom();
  ctx.after(() => closeAllSheets());
  const state = { currentRegion:{id:'code', name:'Code'}, searchKind:'asm', searchQuery:'mov' };
  let finish, cancelled;
  const request = new Promise(resolve => { finish = resolve; });
  openNavigationSearch({
    store:{get:k => state[k], set:p => Object.assign(state, p)},
    backend:{search:() => request, cancelSearch:job => { cancelled = job; }},
  });
  const field = body.querySelector('.field');
  field.querySelector('button').click();
  const input = field.querySelector('input');
  input.value = '';
  input.dispatchEvent({type:'input'});
  assert.equal(cancelled, request);
  finish({results:[{addr:4n,text:'mov old'}]});
  await new Promise(resolve => setImmediate(resolve));
  assert.doesNotMatch(body.textContent, /mov old/);
  assert.equal(field.querySelector('button').textContent, t('btn.find'));
});

test('REG-SEARCH-SUBMIT-DRAFT: All submits its current input; manual tab changes restore drafts', async () => {
  const {body} = installFakeDom();
  const region = {id:'sample', name:'sample', exec:false, size:6n, vmAddr:0n};
  const state = {currentRegion:region, regions:[region], fileInfo:{name:'sample'}};
  const submitted = [];
  const app = {backend:{gen:1}, store:{get:k=>state[k], set:p=>Object.assign(state,p)},
    analysisQueries:{snapshot:async()=>({}), search:async(_s,q)=>{
      submitted.push([...q.hex.bytes]); return {value:[], completeness:'complete', page:{next:null}};
    }}};
  const previous = lang();
  setLang('en');
  try {
    showSearch(app);
    const input = body.querySelector('input');
    const chip = label => body.querySelectorAll('button').find(row=>row.textContent===label).click();
    const enter = async value => {
      input.value = value;
      input.dispatchEvent({type:'input'});
      input.dispatchEvent({type:'keydown',key:'Enter'});
      await new Promise(resolve=>setImmediate(resolve));
    };
    await enter('11 22');
    assert.equal(input.value, '11 22');
    await enter('33 44');
    chip('All');
    await enter('55 66');
    assert.equal(input.value, '55 66');
    assert.deepEqual(submitted, [[17,34],[51,68],[85,102]]);
    chip('All'); input.value = 'title'; chip(t('search.kind.hex'));
    assert.equal(input.value, '55 66');
    chip('All'); assert.equal(input.value, 'title');
  } finally { closeAllSheets(); setLang(previous); }
});

test('REG-SEARCH-ROW-KIND: a symbol-list row alone does not establish a function', () => {
  const previous = lang();
  setLang('en');
  try {
    const labels = ['fixturePaint','fixtureTitle','fixturePointer','fixtureLegacy'];
    const app = {symbols:{functionList:()=>[{name:labels[0],addr:1n}],
      symbolList:()=>labels.map((name,i)=>({name, addr:BigInt(i+1),kind:i===2?2:0}))},
      functions:[{name:labels[3],addr:4n}]};
    const rows = unifiedSearch(app, 'fixture').items;
    assert.equal(rows.length, 4);
    assert.deepEqual(labels.map(name=>rows.find(r=>r.name===name).badge), ['Function','Symbol','Symbol','Function']);
  } finally { setLang(previous); }
});

test('REG-SIDEBAR-ENTER-OWNER: editing during a pending Enter never navigates the earlier reply', async () => {
  const {body} = installFakeDom();
  const {createFunctionSidebar} = await import('../js/ui/function-sidebar.js');
  const oldObserver = globalThis.ResizeObserver;
  let observeAside;
  globalThis.ResizeObserver = class {
    constructor(fn) { this.fn=fn; } observe(node) { if (node.tagName==='ASIDE') observeAside=()=>{node.offsetWidth=250;this.fn();}; }
    disconnect() {}
  };
  const pending = [], opens = [];
  const sidebar = createFunctionSidebar({app:{prefs:{}}, text:(_,en)=>en,
    query:q=> q ? new Promise(resolve=>pending.push({q,resolve})) : Promise.resolve([]),
    labelOf:item=>item.name,currentFunction:()=>null,open:addr=>opens.push(addr),
    isBusy:()=>false,mount:root=>body.append(root)});
  const flush = () => new Promise(resolve=>setImmediate(resolve));
  try {
    sidebar.setVisible(true); observeAside(); await flush();
    const input = sidebar.root.querySelector('input');
    const results = sidebar.root.querySelector('.ui-function-list-body');
    const type = v => {input.value=v;input.dispatchEvent({type:'input'});};
    const enter = () => input.dispatchEvent({type:'keydown',key:'Enter',preventDefault(){}});
    type('Apple'); enter(); type('Berry');
    pending[0].resolve([{name:'Apple',addr:1n}]); await flush();
    assert.notEqual(results.dataset.query,'Berry'); assert.deepEqual(opens,[]);
    enter(); pending[1].resolve([{name:'Berry',addr:2n}]); await flush();
    assert.equal(results.dataset.query,'Berry'); assert.deepEqual(opens,[2n]);
    // Superseding Enter with the same text must not reuse the previous visible row.
    enter(); enter(); pending[2].resolve([{name:'ignored',addr:3n}]); await flush();
    assert.deepEqual(opens,[2n]);
    pending[3].resolve([{name:'Berry',addr:4n}]); await flush();
    assert.deepEqual(opens,[2n,4n]);
  } finally {sidebar.destroy(); if(oldObserver) globalThis.ResizeObserver=oldObserver; else delete globalThis.ResizeObserver;}
});

test('#10273: number rows identify an indexed owner without guessing through unknown bounds', async () => {
  const { numericResultOwner, numericInstructionText } = await import('../js/ui/panels/search.js');
  assert.equal(numericInstructionText({instruction:'MOVZ W3, #0x64 · MOVK W3, #0xff, LSL #16'}),
    'MOVZ W3, #0x64 (100) · MOVK W3, #0xff (255), LSL #16');
  assert.equal(numericInstructionText({instruction:'FMOV S2, #1.5'}), 'FMOV S2, #1.5');
  assert.equal(numericInstructionText({text:'0x64'}), '0x64');
  const symbols = {functionAt:() => ({start:10n, end:14n}), nameAt:() => 'drawTable'};
  assert.match(numericResultOwner({symbols}, {addr:12n}), /drawTable/);
  assert.equal(numericResultOwner({symbols}, {addr:14n}), '');
  symbols.functionAt = () => ({start:10n, end:null});
  assert.equal(numericResultOwner({symbols}, {addr:12n}), '');
  assert.match(numericResultOwner({symbols}, {addr:10n}), /drawTable/);
  symbols.functionAt = () => null;
  symbols.functionStartAt = () => 10n;
  const hit = {addr:12n, instruction:'MOVZ W3, #0x64'};
  assert.match(numericResultOwner({symbols}, hit), /(?:推定|Likely).*drawTable/);
  assert.equal(numericResultOwner({symbols}, {...hit, region:{exec:false}}), '');
  assert.equal(numericResultOwner({symbols}, {addr:12n, text:'64 00 00 00'}), '');
});

test('#10273: named BL text uses the displayed index, keeps scope, pagination and incomplete coverage', async () => {
  const {createAppAnalysisQueryAdapter} = await import('../js/analysis/query/app-adapter.js');
  const {ProgramIndex} = await import('../js/program.js');
  const region = {id:'code', exec:true, vmAddr:0x1000n, size:24n};
  const store = {get:k=>({regions:[region],architecture:'arm64'})[k]};
  const symbols = {nameAt:addr => addr===0x3000n ? '_objc_msgSend' : '_other'};
  const program = new ProgramIndex({
    callFrom:BigUint64Array.of(0xffcn,0x1000n,0x1004n,0x1008n,0x100cn,0x1010n,0x1018n),
    callTo:BigUint64Array.of(0x3000n,0x3000n,0x3000n,0x3000n,0x3000n,0x3004n,0x3000n),
    callKind:Uint8Array.of(0,0,1,2,0,0,0),
  }, symbols, region);
  let rawCalls=0;
  const app={symbols, store,ensureProgram:async()=>program,
    backend:{gen:1,binaryId:'test-10273',search:async()=>{rawCalls++;return {results:[]};}}};
  const adapter=createAppAnalysisQueryAdapter(app);
  const query={kind:'asm',query:'bl _objc_msgSend',regionId:'code'};
  const first=await adapter.search({},query,{limit:1});
  assert.deepEqual(first.value.map(r=>[r.addr,r.byteOff,r.text]),[[0x1000n,0,'bl _objc_msgSend']]);
  assert.equal(first.page.next,1);
  assert.equal(first.status.completeness,'complete');
  const last=await adapter.search({}, {...query,query:'BL   _OBJC_MSGSEND'}, {offset:1,limit:1});
  assert.deepEqual(last.value.map(r=>r.addr),[0x100cn]);
  assert.equal(last.page.next,null);
  assert.equal(rawCalls,0);
  const {installDemandDrivenAnalysis}=await import('../js/analysis/demand-driven-runtime.js');
  installDemandDrivenAnalysis(app);
  const api=app.analysisQueries;
  const hit=await api.search(await api.snapshot(),{...query,from:4});
  assert.deepEqual(hit.value.map(r=>r.addr),[0x100cn]);
  assert.equal(rawCalls,0);
  program.callsCapped=true;
  assert.equal((await adapter.search({},query)).status.completeness,'partial');
  await assert.rejects(adapter.search({},query,{}, {signal:AbortSignal.abort()}),{name:'AbortError'});
  await adapter.search({}, {...query,query:'bl #0x3000'});
  assert.equal(rawCalls,1);
});

test('#10273: instruction text matches bare labels, annotations and display names before the cap', async () => {
  const {installDemandDrivenAnalysis} = await import('../js/analysis/demand-driven-runtime.js');
  const {ProgramIndex} = await import('../js/program.js');
  const region = {id:'__text', exec:true, vmAddr:0x1000n, size:4096n};
  const store = {get:k=>({regions:[region],architecture:'arm64'})[k]};
  const names = new Map([[0x3000n,'_other_call'], [0x3004n,'_objc_msgSend'],
    [0x3008n,'_ZN3Foo6renderEv'], [0x300cn,'-[Panel setTitle:]']]);
  const symbols = {nameAt:addr => names.get(addr)};
  const count = 1007;
  const program = new ProgramIndex({
    callFrom:BigUint64Array.from({length:count},(_,i)=>0x1000n+4n*BigInt(i)),
    callTo:BigUint64Array.from([...Array(1001).fill(0x3000n),0x3004n,0x3004n,0x3004n,0x3008n,0x300cn,0x3004n]),
    callKind:Uint8Array.from([...Array(1001).fill(0),0,2,0,0,0,1]),
  },symbols,region);
  const decoder = [];
  const app = {symbols,store,ensureProgram:async()=>program,
    backend:{gen:1,binaryId:'label-test',search:async q=>{decoder.push(q.query);return {results:[]};}}};
  installDemandDrivenAnalysis(app);
  const api=app.analysisQueries;
  const search=async(query,from=0,page={limit:1000})=>api.search(await api.snapshot(),
    {kind:'asm',query,regionId:region.id,from},page);
  const rows=async (...args)=>(await search(...args)).value.map(r=>r.row);
  for (const q of ['_objc_msgSend','objc_msgSend','OBJC_MSGsend','; _objc_msgSend','0x3004 ; _objc_msgSend']) {
    assert.deepEqual(await rows(q), [1001,1003,1006],q);
  }
  for (const q of ['bl _objc_msgSend','BL  objc_msgSend','bl 0x3004 ; _objc_msgSend']) {
    assert.deepEqual(await rows(q),[1001,1003],q);
  }
  assert.deepEqual(await rows('bl 0x3008 ; _objc_msgSend'),[]);
  assert.deepEqual(await rows('b _objc_msgSend'),[1006]);
  assert.deepEqual(await rows('objc_msgSend',4*1002,{limit:1,offset:1}),[1006]);
  assert.deepEqual(await rows('Foo::render'),[1004]);
  assert.deepEqual(await rows('_ZN3Foo6renderEv'),[1004]);
  const copied = (await search('_ZN3Foo6renderEv')).value[0].text;
  assert.equal(copied,'bl Foo::render ; _ZN3Foo6renderEv');
  assert.deepEqual(await rows(copied),[1004]);
  assert.deepEqual(await rows(copied.replace('bl ', 'bl 0x3008 ; ')),[1004]);
  assert.deepEqual(await rows(copied.replace('bl ', 'bl 0x3004 ; ')),[]);
  assert.deepEqual(await rows(copied.replace('Foo::render','Other')),[]);
  assert.deepEqual(await rows(copied + 'Wrong'),[]);
  assert.deepEqual(await rows('bl -[Panel setTitle:]'),[1005]);
  assert.deepEqual(await rows('setTitle:'),[1005]);
  const capped = await search('_other_call');
  assert.equal(capped.value.length,1000);
  assert.equal(capped.completeness,'truncated');
  assert.deepEqual(decoder,[]);
  names.set(0x3004n, 'renamed_label');
  assert.deepEqual(await rows('renamed_label'),[1001,1003,1006]);
  assert.deepEqual(await rows('objc_msgSend'),[]);
  const plain = ['bl','ret','bl #0x3004','x0','add','nop','add w8,w8,#1'];
  for (const q of plain) await search(q);
  assert.deepEqual(decoder,plain);
  names.set(0x3004n, '_build');
  app.backend.search=async()=>({results:[
    {addr:0x1004n,row:1,text:'ldr w0, [x1]'},
    {addr:0x1fa4n,row:1001,text:'bl 0x3004 ; _build'},
  ]});
  assert.deepEqual(await rows('ld'), [1,1001,1003,1006], 'keep raw matches and deduplicate annotated sites');
  assert.deepEqual(await rows('ld',0,{offset:1,limit:2}),[1001,1003]);
  assert.deepEqual(await rows('ld',4008),[1003,1006]);
  app.backend.search=async()=>({results:[{addr:0x1000n,row:0,text:'mrs x0, tpidr_el0'}]});
  for (const q of ['tpidr_el0','_el0','idr_el','tpidr_']) assert.deepEqual(await rows(q),[0],q);
});
