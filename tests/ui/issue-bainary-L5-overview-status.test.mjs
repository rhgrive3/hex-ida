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

import { buildBeginnerFunctionCard, buildGoalCandidateSummary } from '../../js/ui/function-analysis-presentation.js';
import { functionCountLabel, getCanonicalCounts } from '../../js/ui/canonical-counts.js';
import { collectReport, reportHtml, reportMarkdown } from '../../js/ui/investigation-report.js';
import { collectResultLimitations } from '../../js/ui/limitations-panel.js';
import { genericEvidenceStatus } from '../../js/ui/evidence-model.js';
import { lang } from '../../js/i18n.js';

for (const [locale, unknown] of [['en','Unknown'], ['ja','不明']]) {
  test('REG-RESULT-CARD absent instructions do not imply straight-line execution or a known signature ' + locale, t => {
    const previous = lang();
    t.after(() => setLang(previous));
    setLang(locale);
    const card = buildBeginnerFunctionCard({ model:{}, status:'timeout' });
    assert.ok(card.headline.includes(unknown));
    assert.ok(card.whatItDoes.join(' ').includes(unknown));
    assert.equal(card.technicalDetails.certainty, 'unknown');
    assert.equal(card.technicalDetails.instructionCount, null);
    assert.equal(card.technicalDetails.blockCount, null);
    assert.equal(card.technicalDetails.display.signature.text, unknown);
    assert.equal(card.technicalDetails.display.boundary.text, unknown);
    const partial = buildBeginnerFunctionCard({
      model:{ startAddress:0n, instructions:[{ op:'ret' }], functionPrototype:{
        returnType:'int', params:[{ type:'?' }, { type:'int' }], confirmed:true,
      } },
      decompiler:{ signature:'int fn(int a, int b)', lossReasons:['ambiguous-return'] },
    });
    const { display } = partial.technicalDetails;
    assert.equal(display.returnType.text, unknown);
    assert.equal(display.arguments[0].text, unknown);
    assert.deepEqual(display.arguments[1], { text:'int', certainty:'confirmed' });
    assert.equal(display.signature.certainty, 'unknown');
    assert.equal(partial.technicalDetails.startAddress, '0x0');
    const guessed = buildBeginnerFunctionCard({ model:{ instructions:[{ op:'ret' }] }, decompiler:{ signature:'int fn(void)' } });
    assert.equal(guessed.technicalDetails.display.signature.certainty, 'inferred');
    assert.equal(guessed.technicalDetails.display.returnType.text, unknown);
    for (const verdict of ['unknown', 'none', ['confirmed'], { status:'confirmed' }]) {
      const candidate = buildGoalCandidateSummary({ goal:{ text:'Goal' }, pinpoint:{ verdict, top:{ addr:123n } } });
      assert.equal(candidate.certainty, 'unknown');
      assert.ok(candidate.verdictLabel.includes(unknown));
      assert.doesNotMatch(candidate.headline, /Identified|特定された|object Object/);
    }
    const likely = buildGoalCandidateSummary({ pinpoint:{ verdict:'likely', top:{ addr:1n } } });
    assert.equal(likely.certainty, 'inferred');
    assert.equal(genericEvidenceStatus({ confidence:2 }), 'unverified');
  });

  test('REG-RESULT-COUNT unknown, zero, and interrupted counts in both report formats ' + locale, () => {
    const text = (ja, en) => locale === 'ja' ? ja : en;
    for (const functionCount of [null, false, '', ' ', [], -1, 0.5, NaN, Infinity, Number.MAX_SAFE_INTEGER + 1]) {
      const counts = getCanonicalCounts({ symbols:{ functionCount } }).functions;
      assert.equal(counts.certainty, 'unknown');
      assert.equal(functionCountLabel(counts.countState, text), unknown);
    }
    const zero = getCanonicalCounts({ symbols:{ functionCount:0 } }).functions;
    assert.equal(zero.certainty, 'confirmed');
    assert.equal(zero.discovered, 0);
    const app = {
      symbols:{ functionCount:100, funcs:[0n, 1n], nameAt:a => a === 0n ? 'real' : 'matched',
        nameEvidence:a => a === 0n ? { confirmed:true } : { source:'hexsig', confirmed:false } },
      getAutoAnalysisState:() => ({ staged:{ status:'timed-out' } }),
      autoReport:{ report:{ status:'failed', findings:[{ title:'Pending', verdict:'unverified' }] } },
    };
    const counts = getCanonicalCounts(app).functions;
    assert.equal(counts.certainty, 'unknown');
    const model = collectReport(app);
    assert.equal(model.partialFindings, true);
    assert.equal(model.index.functions.partial, true);
    assert.equal(model.index.functions.total, 100);
    for (const render of [reportHtml, reportMarkdown]) {
      const output = render(model, { ja:locale === 'ja' }).replaceAll('\\', '');
      assert.match(output, new RegExp('Pending.*' + unknown));
      assert.match(output, locale === 'ja' ? /推定名：matched/ : /inferred name: matched/);
      assert.match(output, locale === 'ja' ? /総件数は不明/ : /Total: Unknown/);
      assert.match(output, /0x0/);
    }
    assert.match(reportHtml(model), /data-certainty="unknown"/);
  });
}

test('REG-RESULT-LOSS an absent JS fallback reason does not imply WASM rejected the function', () => {
  const missing = collectResultLimitations({ result:{ engine:'js' } });
  assert.equal(missing.items[0].code, 'unknown');
  for (const result of [{ status:'timeout' }, { truncated:true }, { completeness:'partial' }, { lossReasons:['ambiguous-return'] }]) {
    const model = collectResultLimitations({ result });
    assert.equal(model.partial, true);
    assert.equal(model.hasLimitations, true);
  }
});

test('REG-RESULT-SWITCH never enrich an old function with names from a replacement binary', async () => {
  const { installFunctionAnalysisPresentation } = await import('../../js/ui/function-analysis-presentation.js');
  const { promise, resolve } = Promise.withResolvers();
  const app = {
    backend:{ gen:1 },
    analyzeFunctionAt:() => promise,
    getFunctionEnrichment:() => assert.fail('read replacement symbols'),
    _scheduleV6PostAnalyzeHook:() => assert.fail('published old function'),
  };
  installFunctionAnalysisPresentation(app);
  const analysis = app.analyzeFunctionAt(0n);
  app.backend.gen++;
  resolve({ model:{ startAddress:0n } });
  await assert.rejects(analysis, { name:'AnalysisSnapshotStaleError' });
});

test('REG-RESULT-COUNT a missing region size leaves the total unknown, including after valid regions', () => {
  const bytes = sizes => getCanonicalCounts({ store:{ get:key => key === 'regions'
    ? sizes.map(size => ({ exec:true, size })) : null } }).bytes.executable;
  assert.equal(bytes([10n, null]), null);
  assert.equal(bytes([0n]), 0n);
  assert.equal(bytes([10n, 20n]), 30n);
});

test('#10239 fire-and-forget navigation consumes a stale analysis rejection', async () => {
  const { analyzeForNavigation } = await import('../../js/ui/function-analysis-presentation.js');
  const { installFunctionAnalysisPresentation } = await import('../../js/ui/function-analysis-presentation.js');
  const { promise, resolve } = Promise.withResolvers();
  let started = false;
  const app = {
    backend:{ gen:1 },
    analyzeFunctionAt() { started = true; return promise; },
  };
  installFunctionAnalysisPresentation(app);
  analyzeForNavigation(app, 0n);
  assert.equal(started,true);
  app.backend.gen++;
  resolve(null);
  await new Promise(done => setImmediate(done));
});
