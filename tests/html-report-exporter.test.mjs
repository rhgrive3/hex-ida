import test from 'node:test';
import { createHash } from 'node:crypto';
import { collectReport, reportMarkdown } from '../js/ui/investigation-report.js';
import assert from 'node:assert/strict';
import vm from 'node:vm';
import {
  exportHtmlReport,
  escapeHtml,
  HTML_REPORT_CSP,
  DEFAULT_MAX_HTML_BYTES,
  MIN_HTML_REPORT_BYTES,
} from '../js/ui/html-report-exporter.js';
import {
  EXPORT_FORMATS,
  EXPORT_PREVIEW_CAP_BYTES,
  exportBinExport2,
  createExportInteropController,
  renderExportInteropModal,
} from '../js/ui/export-interop.js';

function createMockDocument() {
  class MockElement {
    constructor(tag) {
      this.tagName = String(tag).toUpperCase();
      this.className = '';
      this.textContent = '';
      this.attributes = new Map();
      this.children = [];
      this.parentNode = null;
      this.listeners = new Map();
      this.disabled = false;
      this.type = '';
      this.style = {};
      this.href = '';
      this.download = '';
      this.clicked = false;
    }

    get isConnected() {
      return this.parentNode !== null;
    }

    setAttribute(name, val) {
      this.attributes.set(name, String(val));
    }

    getAttribute(name) {
      return this.attributes.has(name) ? this.attributes.get(name) : null;
    }

    removeAttribute(name) {
      this.attributes.delete(name);
    }

    appendChild(child) {
      child.parentNode = this;
      this.children.push(child);
      return child;
    }

    remove() {
      if (!this.parentNode) return;
      const idx = this.parentNode.children.indexOf(this);
      if (idx >= 0) this.parentNode.children.splice(idx, 1);
      this.parentNode = null;
    }

    addEventListener(type, fn, opts) {
      const signal = opts?.signal;
      if (signal?.aborted) return;
      if (!this.listeners.has(type)) this.listeners.set(type, new Set());
      const set = this.listeners.get(type);
      set.add(fn);
      if (signal) {
        signal.addEventListener('abort', () => set.delete(fn), { once: true });
      }
    }

    click() {
      this.clicked = true;
      if (this.disabled) return;
      for (const fn of this.listeners.get('click') || []) {
        fn({ target: this, preventDefault() {} });
      }
    }

    findAll(pred, acc = []) {
      if (pred(this)) acc.push(this);
      for (const c of this.children) c.findAll(pred, acc);
      return acc;
    }
  }

  const body = new MockElement('body');
  return {
    body,
    created: [],
    createElement(tag) {
      const node = new MockElement(tag);
      this.created.push(node);
      return node;
    },
  };
}

test('exportHtmlReport: extended §3.1 model, analysisFunctions precedence, Map & Array notes, CSP and offline invariants', () => {
  const model = {
    fileInfo: {
      name: 'BattleCats.macho',
      format: 'Mach-O',
      arch: 'arm64',
      bits: 64,
      sha256: 'deadbeef01234567',
    },
    summary: {
      functionCount: 2,
      classCount: 2,
      stringCount: 42,
      renameCount: 1,
      commentCount: 1,
      bookmarkCount: 3,
    },
    functions: [
      { va: '0x9999', name: 'fallback_should_not_be_used' },
    ],
    analysisFunctions: [
      { address: '0x100004000', name: 'Player::addCoins', size: 128, callerCount: 3, calleeCount: 1, isSdk: false, isTiny: false },
      { address: '0x100004100', name: 'std::__1::vector::push_back', size: 16, callerCount: 12, calleeCount: 0, isSdk: true, isTiny: true },
    ],
    classes: [
      { name: 'Player', kind: 'cpp', vendor: null, isSdk: false, methodCount: 14, address: '0x100020000' },
      { name: 'FirebaseAnalytics', kind: 'objc', vendor: 'Firebase', isSdk: true, methodCount: 5, address: '0x100030000' },
    ],
    fields: [
      { className: 'Player', name: 'coins', offset: 0x18, type: 'int32_t' },
    ],
    notes: {
      names: new Map([['0x100004000', 'Player::addCoins']]),
      comments: [['0x100004000', 'Increments coin balance']],
      types: new Map([['0x100004000', 'void Player::addCoins(Player *self, int32_t delta)']]),
    },
    pseudocodeByAddr: {
      '0x100004000': 'void Player::addCoins(Player *self, int32_t delta) {\n  self->coins += delta;\n}',
    },
  };

  const res = exportHtmlReport(model, { generatedAt: '2026-11-30T12:00:00Z' });
  assert.equal(res.truncated, false);
  assert.equal(res.bytes, Buffer.byteLength(res.html, 'utf8'));
  assert.equal(res.stats.totalFunctions, 2);
  assert.equal(res.stats.includedFunctions, 2);
  assert.equal(res.stats.includedClasses, 2);
  assert.equal(res.stats.includedFields, 1);
  assert.equal(res.stats.includedNotes, 3);
  assert.equal(res.stats.includedPseudocode, 1);
  assert.equal(res.stats.maxBytes, DEFAULT_MAX_HTML_BYTES);

  // Hardened offline CSP & no external network references
  assert.ok(res.html.includes(`content="${HTML_REPORT_CSP}"`));
  assert.match(HTML_REPORT_CSP, /^default-src 'none'; base-uri 'none'; form-action 'none'; /);
  assert.doesNotMatch(HTML_REPORT_CSP, /unsafe-inline/);
  for (const [tag, directive] of [['style', 'style-src'], ['script', 'script-src']]) {
    const blocks = [...res.html.matchAll(new RegExp(`<${tag}>([\\s\\S]*?)</${tag}>`, 'g'))];
    assert.equal(blocks.length, 1);
    const digest = createHash('sha256').update(blocks[0][1], 'utf8').digest('base64');
    assert.ok(HTML_REPORT_CSP.includes(`${directive} 'sha256-${digest}';`), `CSP hash does not match emitted ${tag} bytes`);
  }
  assert.ok(res.html.includes('name="referrer" content="no-referrer"'));
  assert.equal(/https?:\/\//i.test(res.html), false, 'must not contain external http(s) URLs');
  assert.equal(/<link\b/i.test(res.html), false, 'must not contain external link tags');
  assert.equal(/<script\s+src=/i.test(res.html), false, 'must not contain external script src');

  // analysisFunctions precedence over functions
  assert.ok(res.html.includes('Player::addCoins'));
  assert.equal(res.html.includes('fallback_should_not_be_used'), false);
  assert.ok(res.html.includes('Increments coin balance'));
  assert.ok(res.html.includes('self-&gt;coins += delta;'));
});

test('exportHtmlReport: minimal model falls back to model.functions', () => {
  const res = exportHtmlReport({
    binaryName: 'minimal.elf',
    arch: 'x86_64',
    functions: [
      { va: '0x401000', name: 'main', sig: 'int main(int argc, char **argv)', comment: 'entry point' },
    ],
  });
  assert.equal(res.truncated, false);
  assert.equal(res.stats.includedFunctions, 1);
  assert.ok(res.html.includes('minimal.elf'));
  assert.ok(res.html.includes('0x401000'));
  assert.ok(res.html.includes('int main(int argc, char **argv)'));
  assert.ok(res.html.includes('entry point'));
});

test('exportHtmlReport: strict XSS escaping across every dynamic field', () => {
  const xss1 = '<script>alert("xss1")</script>';
  const xss2 = '<img src=x onerror=alert(2)>';
  const xss3 = '"><svg onload=alert(3)>';
  const xss4 = '</script><script>evil()</script>';

  const res = exportHtmlReport({
    fileInfo: { name: xss1, format: xss2, arch: xss3, sha256: xss4 },
    analysisFunctions: [
      { address: '0x1000', name: xss2, sig: xss1, comment: xss3 },
    ],
    classes: [
      { name: xss3, kind: xss2, vendor: xss1, address: '0x2000' },
    ],
    fields: [
      { className: xss1, name: xss2, offset: xss3, type: xss4 },
    ],
    notes: {
      names: [['0x1000', xss1]],
      comments: [['0x1000', xss2]],
      types: [['0x1000', xss4]],
    },
    pseudocodeByAddr: {
      '0x1000': `int f() { /* ${xss4} */ return 0; }`,
    },
  });

  // Only the single trusted inline <script> tag should exist
  const scriptOpenCount = (res.html.match(/<script\b/gi) || []).length;
  const scriptCloseCount = (res.html.match(/<\/script>/gi) || []).length;
  assert.equal(scriptOpenCount, 1);
  assert.equal(scriptCloseCount, 1);
  assert.equal(res.html.includes('<img '), false);
  assert.equal(res.html.includes('<svg '), false);
  assert.equal(res.html.includes('alert("xss1")'), false);
  assert.ok(res.html.includes(escapeHtml(xss1)));
  assert.ok(res.html.includes(escapeHtml(xss2)));
  assert.ok(res.html.includes(escapeHtml(xss3)));
  assert.ok(res.html.includes(escapeHtml(xss4)));
});

test('exportHtmlReport: inline search script uses 120ms debounce and DOM textContent filtering', () => {
  const res = exportHtmlReport({
    fileInfo: { name: 'search_test.bin' },
    analysisFunctions: [
      { address: '0x1000', name: 'Wallet::addGold', isSdk: false },
      { address: '0x2000', name: 'UnityEngine::Log', isSdk: true },
    ],
  });

  const match = res.html.match(/<script>([\s\S]*?)<\/script>/);
  assert.ok(match, 'inline script must exist');
  const scriptBody = match[1];
  assert.equal(/innerHTML|outerHTML|document\.write|eval\s*\(/i.test(scriptBody), false);
  assert.ok(scriptBody.includes('textContent'));
  assert.ok(scriptBody.includes('120'));

  // Execute the inline script in an isolated VM sandbox with a mock DOM
  const rows = [
    { textContent: '0x1000 Wallet::addGold', hidden: false, getAttribute: (k) => (k === 'data-sdk' ? null : '1') },
    { textContent: '0x2000 UnityEngine::Log SDK', hidden: false, getAttribute: (k) => (k === 'data-sdk' ? '1' : '1') },
  ];
  const listeners = new Map();
  const input = {
    value: '',
    addEventListener(ev, fn) { listeners.set(`input:${ev}`, fn); },
  };
  const hideSdk = {
    checked: false,
    addEventListener(ev, fn) { listeners.set(`sdk:${ev}`, fn); },
  };
  const status = { textContent: '' };
  const scheduled = [];

  const sandbox = {
    document: {
      getElementById(id) {
        if (id === 'hex-search') return input;
        if (id === 'hex-search-status') return status;
        if (id === 'hex-hide-sdk') return hideSdk;
        return null;
      },
      querySelectorAll() { return rows; },
    },
    setTimeout(fn, ms) {
      const id = scheduled.length + 1;
      scheduled.push({ id, fn, ms, cleared: false });
      return id;
    },
    clearTimeout(id) {
      const item = scheduled.find((s) => s.id === id);
      if (item) item.cleared = true;
    },
  };

  vm.runInNewContext(scriptBody, sandbox);
  assert.equal(status.textContent, '2 / 2 matched');

  // Typing triggers 120ms debounce; rapid second keystroke clears first timer
  input.value = 'w';
  listeners.get('input:input')();
  input.value = 'wallet';
  listeners.get('input:input')();
  assert.equal(scheduled.length, 2);
  assert.equal(scheduled[0].ms, 120);
  assert.equal(scheduled[0].cleared, true);
  assert.equal(scheduled[1].cleared, false);

  scheduled[1].fn();
  assert.equal(rows[0].hidden, false);
  assert.equal(rows[1].hidden, true);
  assert.equal(status.textContent, '1 / 2 matched');

  // Clearing query + enabling Hide SDK hides only SDK row
  input.value = '';
  hideSdk.checked = true;
  listeners.get('sdk:change')();
  assert.equal(rows[0].hidden, false);
  assert.equal(rows[1].hidden, true);
  assert.equal(status.textContent, '1 / 2 matched');
});

test('exportHtmlReport: UTF-8 byte budget truncates cleanly with well-formed HTML', () => {
  const bigFuncs = [];
  for (let i = 0; i < 400; i += 1) {
    bigFuncs.push({
      address: `0x${(0x10000 + i * 16).toString(16)}`,
      name: `関数_${i}_${'あ'.repeat(40)}`,
      size: 64,
    });
  }
  const budget = 10 * 1024; // 10 KiB tight budget
  const res = exportHtmlReport({
    fileInfo: { name: 'huge_game.bin' },
    analysisFunctions: bigFuncs,
  }, { maxBytes: budget });

  assert.equal(res.truncated, true);
  assert.ok(res.bytes <= budget, `expected bytes (${res.bytes}) <= budget (${budget})`);
  assert.equal(res.bytes, Buffer.byteLength(res.html, 'utf8'));
  assert.ok(res.stats.includedFunctions > 0 && res.stats.includedFunctions < bigFuncs.length);
  assert.ok(res.html.includes('data-role="truncation-notice"'));

  // Verify well-formed structural tags
  assert.ok(res.html.startsWith('<!doctype html>'));
  assert.ok(res.html.trimEnd().endsWith('</html>'));
  assert.equal((res.html.match(/<section\b/g) || []).length, (res.html.match(/<\/section>/g) || []).length);
  assert.equal((res.html.match(/<table\b/g) || []).length, (res.html.match(/<\/table>/g) || []).length);
  assert.equal((res.html.match(/<tbody\b/g) || []).length, (res.html.match(/<\/tbody>/g) || []).length);
  assert.equal((res.html.match(/<main\b/g) || []).length, (res.html.match(/<\/main>/g) || []).length);
});

test('export-interop.js: html-report format, read-only applyImport, downloadBaseName, all 7 downloads & 64 KiB DOM cap', () => {
  assert.ok(EXPORT_FORMATS.includes('html-report'));
  assert.equal(EXPORT_FORMATS.length, 7);

  // Build a model large enough that html-report exceeds 64 KiB
  const manyFuncs = [];
  for (let i = 0; i < 650; i += 1) {
    manyFuncs.push({
      va: `0x${(0x100000 + i * 16).toString(16)}`,
      address: `0x${(0x100000 + i * 16).toString(16)}`,
      name: `fn_long_symbol_name_${i}_${'x'.repeat(60)}`,
      sig: `int fn_${i}(int a, int b)`,
    });
  }
  const model = {
    fileInfo: { name: 'dir/sub/my game:v2.macho', format: 'Mach-O', arch: 'arm64' },
    binaryName: 'my_game.macho',
    arch: 'arm64',
    functions: manyFuncs.slice(0, 3),
    analysisFunctions: manyFuncs,
    structs: [],
    enums: [],
    globals: [],
  };

  const ctrl = createExportInteropController({ model, deltaState: { binaryName: 'my_game.macho' } });
  const snapHtml = ctrl.open({ format: 'html-report', model });
  assert.equal(snapHtml.open, true);
  assert.equal(snapHtml.format, 'html-report');
  assert.equal(snapHtml.previewError, null);
  assert.equal(snapHtml.downloadBaseName, 'my_game_v2.macho');
  assert.ok(Buffer.byteLength(snapHtml.previewText, 'utf8') > EXPORT_PREVIEW_CAP_BYTES, 'full HTML previewText must exceed 64 KiB');

  // Read-only applyImport contract for html-report
  const impRes = ctrl.applyImport('<html></html>');
  assert.equal(impRes.ok, false);
  assert.ok(Array.isArray(impRes.errors) && impRes.errors.length > 0);
  assert.match(impRes.errors[0], /read-only/i);

  // Modal renders all 6 tabs + download button + 64 KiB capped <pre>
  const doc = createMockDocument();
  const downloads = [];
  const view = renderExportInteropModal(ctrl, {
    document: doc,
    downloadImpl: (payload) => downloads.push(payload),
  });

  const pre = view.element.findAll((n) => n.getAttribute('data-role') === 'export-preview')[0];
  const dlBtn = view.element.findAll((n) => n.getAttribute('data-role') === 'export-download')[0];
  assert.ok(pre && dlBtn);
  assert.equal(pre.getAttribute('data-truncated'), 'true');
  assert.ok(Buffer.byteLength(pre.textContent, 'utf8') < Buffer.byteLength(snapHtml.previewText, 'utf8'));
  assert.equal(dlBtn.disabled, false);

  // Downloading html-report delivers FULL untruncated HTML
  dlBtn.click();
  assert.equal(downloads.length, 1);
  assert.equal(downloads[0].format, 'html-report');
  assert.equal(downloads[0].filename, 'my_game_v2.macho-report.html');
  assert.equal(downloads[0].mimeType, 'text/html;charset=utf-8');
  assert.equal(downloads[0].text, snapHtml.previewText);

  // Verify all other 6 formats download cleanly (including binary decode for binexport2)
  const expectedExt = {
    'c-header': '.h',
    'interop-json': '.interop.json',
    'dwarf-json': '.dwarf.json',
    'hexdb-delta-v2': '.hexdelta.json',
    binexport2: '.BinExport',
    'frida-script': '.frida.js',
  };
  for (const [fmt, ext] of Object.entries(expectedExt)) {
    ctrl.setFormat(fmt);
    dlBtn.click();
    const last = downloads[downloads.length - 1];
    assert.equal(last.format, fmt);
    assert.equal(last.filename, `my_game_v2.macho${ext}`);
    if (fmt === 'binexport2') {
      assert.ok(last.bytes instanceof Uint8Array);
      assert.deepEqual(last.bytes, exportBinExport2(model).bytes);
      assert.equal(last.mimeType, 'application/octet-stream');
    } else {
      assert.equal(typeof last.text, 'string');
      assert.ok(last.text.length > 0);
    }
  }

  // When previewError occurs (e.g. >512 KiB hexdb-delta-v2), download button is disabled and no-ops
  const errSnap = ctrl.open({
    format: 'hexdb-delta-v2',
    model,
    deltaState: { displayHints: { huge: 'A'.repeat(600 * 1024) } },
  });
  assert.ok(errSnap.previewError, 'previewError must be populated on error');
  assert.equal(dlBtn.disabled, true);
  assert.equal(dlBtn.getAttribute('disabled'), 'disabled');
  const countBefore = downloads.length;
  dlBtn.click();
  assert.equal(downloads.length, countBefore, 'disabled download button must not trigger download');

  view.destroy();
});

test('export-interop.js: default download path guards non-browser env and uses delayed revokeObjectURL in browser', () => {
  const ctrl = createExportInteropController({ model: { binaryName: 'app.bin', functions: [] } });
  ctrl.open({ format: 'html-report' });

  // Non-browser guard: temporarily remove URL.createObjectURL
  const origCreate = globalThis.URL.createObjectURL;
  const origRevoke = globalThis.URL.revokeObjectURL;
  try {
    globalThis.URL.createObjectURL = undefined;
    const doc = createMockDocument();
    const view = renderExportInteropModal(ctrl, { document: doc });
    const dlBtn = view.element.findAll((n) => n.getAttribute('data-role') === 'export-download')[0];
    assert.doesNotThrow(() => dlBtn.click());
    view.destroy();

    // Browser path with mocked createObjectURL / revokeObjectURL
    const createdUrls = [];
    const revokedUrls = [];
    globalThis.URL.createObjectURL = (blob) => {
      assert.ok(blob instanceof Blob);
      const u = 'blob:hex-test-1';
      createdUrls.push(u);
      return u;
    };
    globalThis.URL.revokeObjectURL = (u) => {
      revokedUrls.push(u);
    };
    const doc2 = createMockDocument();
    const view2 = renderExportInteropModal(ctrl, { document: doc2 });
    const dlBtn2 = view2.element.findAll((n) => n.getAttribute('data-role') === 'export-download')[0];
    dlBtn2.click();
    assert.deepEqual(createdUrls, ['blob:hex-test-1']);
    const anchor = doc2.created.find((n) => n.tagName === 'A');
    assert.ok(anchor);
    assert.equal(anchor.download, 'app.bin-report.html');
    assert.equal(anchor.clicked, true);
    // Revoke is delayed (not synchronous)
    assert.equal(revokedUrls.length, 0);
    view2.destroy();
  } finally {
    globalThis.URL.createObjectURL = origCreate;
    globalThis.URL.revokeObjectURL = origRevoke;
  }
});


test('#9993: truncation counts only rows actually retained and preserves fitting rows', () => {
  const model = { analysisFunctions:Array.from({length:100},(_,i)=>({address:String(1000+i),name:'function_'+i+'あ'.repeat(15)})), classes:[{name:'Example'}] };
  for (let maxBytes=1; maxBytes<MIN_HTML_REPORT_BYTES; maxBytes++) {
    assert.throws(()=>exportHtmlReport(model,{maxBytes,generatedAt:'fixed'}),RangeError);
  }
  for (const maxBytes of [MIN_HTML_REPORT_BYTES,MIN_HTML_REPORT_BYTES+1,256,4700,5061,5400,5900,10000,15999]) {
    const result = exportHtmlReport(model,{maxBytes,generatedAt:'fixed'});
    assert.ok(result.bytes <= maxBytes);
    assert.equal(result.bytes, Buffer.byteLength(result.html,'utf8'));
    assert.match(result.html,/^<!doctype html>/i);
    assert.match(result.html,/<head>[\s\S]*<title>[\s\S]*<\/title>[\s\S]*<\/head>/i);
    assert.match(result.html,/<body(?:\s[^>]*)?>[\s\S]*<\/body>\s*<\/html>\s*$/i);
    const retained = (result.html.match(/<tr data-searchable="1"/g) || []).length;
    assert.equal(retained,result.stats.includedFunctions+result.stats.includedClasses+result.stats.includedFields+result.stats.includedNotes);
    if (maxBytes === 10000) assert.ok(result.stats.includedFunctions > 0);
  }
});


test('#9993: investigation reports contain only recorded verdicts and single-line Markdown fields', () => {
  const app = {lastGoalContext:{goal:{id:'sample'},pinpoint:{verdict:'toString',top:{name:'sample',addr:16n}}}};
  assert.deepEqual(collectReport(app,{now:new Date('invalid')}).findings,[]);
  assert.ok(Number.isFinite(Date.parse(collectReport({},null).generatedAt)));
  const out = reportMarkdown({file:{name:'Sample (name)!'},generatedAt:'2026\rnote',functions:[{addr:16n,name:'name (test)!',comment:'first\rsecond'}],patches:[{addr:16n,offset:0n,before:'01\r02',after:'03',label:'sample'}]},{ja:false});
  assert.ok(!out.includes('\r'));
  assert.ok(out.includes('Created: 2026 note'));
  assert.ok(out.includes('name \\(test\\)\\!'));
  assert.ok(out.includes('first second'));
  assert.ok(out.includes('01 02'));
});

test('#9993: an omitted note cannot look like an empty report when the full notice narrowly misses', () => {
  for (const name of ['Reading list', '読書メモ・春']) {
    const options = { generatedAt: 'fixed' };
    const empty = exportHtmlReport({ binaryName: name }, options);
    const model = { binaryName: name, notes: { types: { 32: '果物' } } };
    const full = exportHtmlReport(model, options);
    for (const maxBytes of [empty.bytes, empty.bytes + 1, full.bytes - 1, full.bytes]) {
      const result = exportHtmlReport(model, { ...options, maxBytes });
      assert.equal(result.bytes, Buffer.byteLength(result.html));
      assert.ok(result.bytes <= maxBytes);
      assert.ok(result.html.includes(name));
      assert.equal(result.stats.totalNotes, 1);
      assert.equal(result.stats.includedNotes, Number(maxBytes === full.bytes));
      if (maxBytes < full.bytes) {
        assert.equal(result.truncated, true);
        assert.match(result.html, /data-role="truncation-notice">Report truncated/);
        assert.match(result.html, /<dl class="kpi">/);
        assert.notEqual(result.html, empty.html);
      } else {
        assert.equal(result.html, full.html);
        assert.match(result.html, /id="hex-search"/);
        assert.ok(result.html.includes('果物'));
      }
    }
  }
});
