import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { Emulator, EmulatorFault } from '../js/emu-base.js';
import { setLang, lang } from '../js/i18n.js';

const backendSrc = fs.readFileSync(new URL('../js/backend.js', import.meta.url), 'utf8');
const appSrc = fs.readFileSync(new URL('../js/app.js', import.meta.url), 'utf8');
const toolsBaseSrc = fs.readFileSync(new URL('../js/tools-base.js', import.meta.url), 'utf8');

test('B3 [1]: legacySliceCapability and applySlice fallback support x86_64/x86_64h/riscv64 Mach-O slices', () => {
  assert.match(backendSrc, /function legacySliceCapability\(slice\)[\s\S]*?const x64 = architecture === 'x86_64'[\s\S]*?canDisassemble,\s*canAnalyzeDataflow:aarch64/);
  assert.match(backendSrc, /viewerCanDisassemble:canDisassemble/);
  assert.match(appSrc, /fallbackCanDisasm = !!\(slice\?\.info\?\.isArm64 \|\| \/\^\(arm64\|arm64e\|arm64_32\|x86_64\|x86_64h\|amd64\|x64\|riscv64\)\$\/i\.test\(fallbackArch\)\)/);
});

test('B3 [2a]: app.js plainWarningText and friendlyWarning translate unsupported format warnings in English UI', () => {
  assert.match(appSrc, /function translateKnownWarning\(message\)/);
  assert.match(appSrc, /Unsupported executable format \(could not detect/);
  assert.match(appSrc, /return translateKnownWarning\(m\);/);
  assert.match(appSrc, /const localized = translateKnownWarning\(m\);/);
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
