import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { Emulator, EmulatorFault } from '../js/emu-base.js';
import { setLang, lang, plainWarningText, groupedWarningTexts, friendlyWarning } from '../js/i18n.js';

const backendSrc = fs.readFileSync(new URL('../js/backend.js', import.meta.url), 'utf8');
const appSrc = fs.readFileSync(new URL('../js/app.js', import.meta.url), 'utf8');
const toolsBaseSrc = fs.readFileSync(new URL('../js/tools-base.js', import.meta.url), 'utf8');

test('B3 [1]: legacySliceCapability and applySlice fallback support x86_64/x86_64h/riscv64 Mach-O slices', () => {
  assert.match(backendSrc, /function legacySliceCapability\(slice\)[\s\S]*?const x64 = architecture === 'x86_64'[\s\S]*?canDisassemble,\s*canAnalyzeDataflow:aarch64/);
  assert.match(backendSrc, /viewerCanDisassemble:canDisassemble/);
  assert.match(appSrc, /fallbackCanDisasm = !!\(slice\?\.info\?\.isArm64 \|\| \/\^\(arm64\|arm64e\|arm64_32\|x86_64\|x86_64h\|amd64\|x64\|riscv64\)\$\/i\.test\(fallbackArch\)\)/);
});

test('file warnings translate known messages across banner, file sheet and toast while preserving unknown diagnostics', () => {
  const prev = lang();
  try {
    const warning = 'segment 4 uses unsupported pointer format 37';
    const indirectWarning = (index) => `Mach-O indirect symbol index ${index} has no usable LC_SYMTAB record`;
    const aggregate = 'Mach-O has 4176 indirect symbol entries without a usable LC_SYMTAB record';
    const unrelated = 'Mach-O indirect symbol index 7 lies beyond the table';
    setLang('ja');
    assert.match(plainWarningText(warning), /セグメント 4.*ポインタ形式 37/);
    assert.match(friendlyWarning(warning), /ポインタ形式 37/);
    for (const index of ['0', '7', '4294967295']) {
      const detail = `Mach-O の間接シンボル（インデックス ${index}）に対応する有効な LC_SYMTAB エントリがありません。`;
      assert.equal(plainWarningText(indirectWarning(index)), detail);
      assert.ok(friendlyWarning(indirectWarning(index)).endsWith(detail));
    }
    assert.match(plainWarningText(aggregate), /Mach-O の間接シンボル 4[,.\s]?176 件.*LC_SYMTAB/);
    assert.equal(plainWarningText(unrelated), unrelated);
    assert.equal(plainWarningText('unknown detail 0xbeef'), 'unknown detail 0xbeef');
    setLang('en');
    assert.equal(plainWarningText(warning), warning);
    assert.equal(plainWarningText(indirectWarning('7')), indirectWarning('7'));
    assert.equal(plainWarningText(aggregate), aggregate);
    const unsupported = '対応していない実行ファイル形式です（Mach-O を判定できませんでした）';
    assert.equal(plainWarningText(unsupported), 'Unsupported executable format (could not detect Mach-O).');
    assert.match(friendlyWarning(unsupported), /Unsupported executable format/);
  } finally { setLang(prev); }
});

test('B3 [2b]: emu-base.js Emulator errors and EmulatorFault messages are localized for English UI (e.g. brk #0)', async () => {
  const prevLang = lang();
  try {
    setLang('en');
    const emu = new Emulator({
      fetch: async () => ({ mn: 'brk', ops: '#0' }),
    });
    emu.reset(0x1000n);
    const res = await emu.step();
    assert.equal(res.ok, false);
    assert.ok(!/[\u3040-\u30ff\u4e00-\u9fff]/.test(res.reason), `Expected English error, got: ${res.reason}`);
    assert.match(res.reason, /Unsupported instruction in emulator: brk #0/);

    const pacEmu = new Emulator({
      fetch: async () => ({ mn: 'pacia', ops: 'x0, x1' }),
    });
    pacEmu.reset(0x1000n);
    const pacRes = await pacEmu.step();
    assert.equal(pacRes.ok, false);
    assert.equal(pacRes.code, 'pointer-authentication-unsupported');
    assert.ok(!/[\u3040-\u30ff\u4e00-\u9fff]/.test(pacRes.reason), `Expected English EmulatorFault, got: ${pacRes.reason}`);
  } finally {
    setLang(prevLang || 'ja');
  }
});

test('B3 [2c]: tools-base.js Patches sheet restricts iOS code-signing note to Mach-O binaries', () => {
  assert.match(toolsBaseSrc, /if \(fmt === 'macho'\)\s*\{\s*body\.append\(noteBox\(t\('patches\.signing'\)\)\)/);
});

// Inspect an isolated copy so a missing entry exercises the real lookup without
// exposing mutable tables or recording user text in the application.
test('REG-TOOLS-I18N: detect missing English fallbacks and mismatched placeholders', async () => {
  const src = fs.readFileSync(new URL('../js/i18n.js', import.meta.url), 'utf8');
  const isolated = src.replace("'./ui-root.js'", JSON.stringify(new URL('../js/ui-root.js', import.meta.url).href));
  const { STRINGS, setLang, t } = await import('data:text/javascript;base64,' +
    Buffer.from(isolated + '\nexport { STRINGS };').toString('base64'));
  const refs = [toolsBaseSrc, fs.readFileSync(new URL('../js/plugins.js', import.meta.url), 'utf8')]
    .flatMap(source => [...source.matchAll(/\bt\('((?:plugins|patches)\.[^']+)'/g)].map(m => m[1]));
  const placeholders = text => [...text.matchAll(/\{(\w+)\}/g)].map(m => m[1]).sort();
  function gaps() {
    const issues = [];
    const { en, ja } = STRINGS;
    for (const key of new Set([...Object.keys(en), ...Object.keys(ja), ...refs])) {
      if (en[key] === '' && ja[key] === '') continue; // Intentional empty labels such as empty.firstTime.
      if (!Object.hasOwn(en, key) || !en[key]?.trim()) issues.push(`${key}: missing English fallback`);
      else if (!Object.hasOwn(ja, key) || !ja[key]?.trim()) issues.push(`${key}: falls back to English`);
      else if (placeholders(en[key]).join() !== placeholders(ja[key]).join()) issues.push(`${key}: placeholders differ`);
      if (issues.length === 20) break;
    }
    return issues;
  }
  assert.deepEqual(gaps(), []);
  setLang('ja');
  STRINGS.en['test.label'] = 'Count {n}';
  assert.equal(t('test.label', { n: 0 }), 'Count 0');
  assert.deepEqual(gaps(), ['test.label: falls back to English']);
  STRINGS.ja['test.label'] = '{count} 件';
  assert.deepEqual(gaps(), ['test.label: placeholders differ']);
  delete STRINGS.en['test.label'];
  assert.deepEqual(gaps(), ['test.label: missing English fallback']);
  setLang('en');
  assert.equal(t('test.label'), 'test.label');
  assert.equal(t('constructor'), 'constructor');
  for (let i = 0; i < 30; i++) STRINGS.en['test.' + i] = 'Example';
  assert.equal(gaps().length, 20);
  assert.ok(refs.includes('plugins.title'));
  assert.ok(refs.includes('patches.title'));
});

// REG-CLASSIC-PSEUDO-LOCALE: catalog-only checks miss direct Japanese literals.
// Replay a small, controlled successful worker reply; leave user symbols and code verbatim.
test('classic pseudocode sheet, line menu and symbol detail use the selected language', async () => {
  const { registerHooks } = await import('node:module');
  const { installSheetDom } = await import('./helpers/sheet-dom.mjs');
  const { closeAllSheets, closeMenu } = await import('../js/ui.js');
  const rpc = new URL('../js/platform/decompile-rpc.js', import.meta.url).href;
  const synthetic = 'data:text/javascript,' + encodeURIComponent(`export async function decompileOffThread() {
    return { warnings: [], ctx: { carry: { reg: 'x0', steps: 2 } }, lines: [
      { kind: 'sig', text: 'int 入力() {' },
      { kind: 'stmt', text: 'return f();', addr: 4096n },
      { kind: 'brace', text: '}' }
    ] };
  }`);
  const hook = registerHooks({ resolve(id, ctx, next) {
    const res = next(id, ctx);
    return res.url === rpc && ctx.parentURL?.endsWith('/js/tools-base.js')
      ? { url: synthetic, shortCircuit: true } : res;
  } });
  const prior = lang();
  const globals = Object.fromEntries(['document', 'window', 'requestAnimationFrame', 'localStorage'].map(k => [k, Object.getOwnPropertyDescriptor(globalThis, k)]));
  try {
    const { showDecompiler } = await import('../js/tools-base.js');
    for (const locale of ['en', 'ja']) {
      const en = locale === 'en';
      const overlays = installSheetDom();
      setLang(locale);
      const create = document.createElement;
      const clicks = new WeakMap();
      document.createElement = tag => {
        const n = create(tag);
        n.before = child => { const parent = n.parentNode; if (parent) { child.parentNode = parent; parent.children.splice(parent.children.indexOf(n), 0, child); } };
        n.getBoundingClientRect = () => ({ left: 0, top: 0, width: 100, height: 80 });
        const add = n.addEventListener.bind(n);
        n.addEventListener = (type, fn) => { if (type === 'click') clicks.set(n, fn); add(type, fn); };
        return n;
      };
      const app = {store:{get:key => key === 'currentRegion' ? { id: 0 } : undefined},
        symbols:{nameAt:()=> '_Z3fooi'}, analyzeFunctionAt:async () => ({
          instructions:1, model:{instructions:[{ address:4096n, row:0, isCall:true, callTarget:8192n, mnemonic:'bl', operands:'0x2000' }]}
        })};
      await showDecompiler(app, 4096n);
      const buttons = () => overlays.querySelectorAll('button');
      for (const label of en ? ['Show assembly','Show annotations','View graph','Map lines to instructions'] :
        ['アセンブリを併記','日本語の注釈','図で見る','命令との双方向対応']) {
        assert.ok(buttons().some(b => b.textContent === label), label);
      }
      assert.match(overlays.textContent, en ? /Instructions: 1 → pseudocode lines: 1/ : /1 命令 → 1 行/);
      assert.match(overlays.textContent, en ? /Result: x0 .*2/ : /result ＝ x0（2/);
      assert.match(overlays.textContent, /int 入力\(\)/);
      // The real event is delegated. Supply the row as the browser's closest() result.
      const code = overlays.querySelector('.codeview');
      const rows = code.querySelectorAll('.cl');
      const row = rows.find(r => r.classList.contains('tappable'));
      assert.ok(row, 'real mapped instruction row');
      clicks.get(code)({target:{closest:()=>row}});
      const mg = overlays.querySelector('.menu');
      assert.ok(mg);
      const openName = en ? 'Show original symbol name' : 'この名前の元の形を見る';
      assert.match(mg.textContent, en ? /Go to the first corresponding instruction/ : /対応する先頭命令へ移動/);
      assert.match(mg.textContent, en ? /Open called function/ : /呼んでいる相手を調べる/);
      mg.querySelectorAll('button').find(b => b.textContent === openName).click();
      assert.match(overlays.textContent, en ? /Original linker symbol/ : /リンカが残した、そのままの名前/);
      assert.match(overlays.textContent, /_Z3fooi/);
      if (en) assert.doesNotMatch(overlays.textContent.replaceAll('入力',''), /[\u3040-\u30ff\u4e00-\u9fff]/);
      closeMenu(); closeAllSheets();
    }
  } finally {
    closeMenu(); closeAllSheets(); hook.deregister(); setLang(prior);
    for (const [k, desc] of Object.entries(globals)) { if (desc) Object.defineProperty(globalThis,k,desc); else delete globalThis[k]; }
  }
});

// REG-WARNING-WALL: 193 skipped initializers of bainary-test-small filled the
// warning with one paragraph that differed only in its addresses.
test('file warnings that differ only in an address are counted on one line', () => {
  const prior = lang(); setLang('ja');
  try {
    const skipped = (slot, reason) => `Ignored Mach-O initializer offset at 0x${slot.toString(16)} (raw 0x${(slot * 3).toString(16)}): ${reason}`;
    const lines = groupedWarningTexts([...Array.from({ length: 193 }, (_, i) => skipped(0x1000 + i * 4, 'unmapped')),
      skipped(0x9000, 'data-in-code'), 'Mach-O symbol table is truncated', 'Diagnostic 1: a', 'Diagnostic 2: a',
      'load command 0xc: invalid dylib command size 16', 'load command 0xd: invalid dylib command size 16']);
    assert.equal(lines.length, 7, 'other reasons and plain numbers stay separate');
    assert.match(lines[0], /0x1000.*unmapped.*ほかに 192 件/);
    assert.doesNotMatch(lines[1], /ほかに/);
    assert.doesNotMatch(lines[0], /Ignored Mach-O/);
    setLang('en');
    assert.match(groupedWarningTexts([skipped(0x10, 'unmapped'), skipped(0x20, 'unmapped')])[0], /Ignored Mach-O.*1 more like this/);
  } finally { setLang(prior); }
});

test('file warning groups preserve unknown names, raw values and known reasons', () => {
  const prior = lang();
  try {
    for (const locale of ['ja','en']) {
      setLang(locale);
      // Section names are diagnostic data, not addresses to normalize.
      const unknown = [
        'section data at 0x1 has invalid alignment exponent 64',
        'section data at 0x2 has invalid alignment exponent 64',
        'Warning: raw 0x10 bytes requested',
        'Warning: raw 0x20 bytes requested',
      ];
      assert.deepEqual(groupedWarningTexts(unknown), unknown);
      const twoReasons = [
        'Ignored Mach-O initializer offset at 0x10 (raw 0x20): invalid value at 0x3',
        'Ignored Mach-O initializer offset at 0x11 (raw 0x21): invalid value at 0x4',
      ];
      assert.equal(groupedWarningTexts(twoReasons).length,2);
      // Known repeated address fields still group, without grouping distinct kinds.
      const known = [
        ...['initializer offset','constructor pointer','terminator pointer','TLV initializer pointer']
          .map(kind => a => `Ignored Mach-O ${kind} at 0x${a} (raw 0x${a}): unmapped`),
        a => `Ignored Mach-O interpose tuple at 0x${a}: unmapped`,
        ...['CIE','FDE'].map(kind => a => `.eh_frame: ${kind} at 0x${a} rejected: unavailable`),
      ];
      const lines=groupedWarningTexts(known.flatMap(make=>[make('10'),make('20')]));
      assert.equal(lines.length,known.length);
      const count=locale==='ja'?/ほかに 1 件/:/1 more like this/;
      for(const line of lines) assert.match(line,count);
      assert.match(groupedWarningTexts([unknown[0],unknown[0]])[0],count);
      assert.equal(groupedWarningTexts([
        ...unknown,
        ...twoReasons,
        ...known.flatMap(make=>[make('10'),make('20')]),
      ]).length,unknown.length+twoReasons.length+known.length);
    }
  } finally { setLang(prior); }
});

test('grouped warning fallback keeps localized detail and adds originals only when needed', async () => {
  const { App } = await import('../js/app.js');
  const { t } = await import('../js/i18n.js');
  const prior = lang();
  const documentDescriptor = Object.getOwnPropertyDescriptor(globalThis, 'document');
  const render = (warnings, truncated = false) => {
    const banner = { ownerDocument: null, textContent: '', hidden: true };
    App.prototype._renderIntegrityBanner.call({ dom: { integrityBanner: banner } }, { warnings, truncated });
    assert.equal(banner.hidden, false);
    return banner.textContent;
  };
  try {
    delete globalThis.document;
    const message = 'Ignored Mach-O initializer offset at 0x10 (raw 0x20): fixture warning';
    const messages = [message, 'Ignored Mach-O initializer offset at 0x11 (raw 0x21): fixture warning'];
    for (const locale of ['ja', 'en']) {
      setLang(locale);
      const label = locale === 'ja' ? 'すべての警告の原文' : 'All original warnings';
      const grouped = groupedWarningTexts(messages).join(' / ');
      const localized = [t('err.truncatedBannerDetail'), grouped].join(' / ');
      assert.equal(render(messages, true), t('err.truncatedBannerTitle') + ' — ' + localized + ' / ' + label + ': ' + messages.join(' / '));
      const single = groupedWarningTexts([message])[0];
      const singleSuffix = locale === 'ja' ? ' / ' + label + ': ' + message : '';
      assert.equal(render([message]), t('err.warningBannerTitle') + ' — ' + single + singleSuffix);
      const distinct = ['Fixture warning A', 'Fixture warning B'];
      assert.equal(render(distinct), t('err.warningBannerTitle') + ' — ' + distinct.join(' / '));
      const translated = ['Mach-O symbol table is truncated'];
      assert.equal(render(translated), t('err.warningBannerTitle') + ' — ' + plainWarningText(translated[0]));
    }
  } finally {
    if (documentDescriptor) Object.defineProperty(globalThis, 'document', documentDescriptor);
    else delete globalThis.document;
    setLang(prior);
  }
});
