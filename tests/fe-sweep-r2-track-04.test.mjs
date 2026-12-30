import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { functionAnalysisUiRoute } from '../js/tools.js';

const toolsBaseSrc = fs.readFileSync(new URL('../js/tools-base.js', import.meta.url), 'utf8');
const toolsSrc = fs.readFileSync(new URL('../js/tools.js', import.meta.url), 'utf8');

test('R2-T4-01: showDebugger and showPatchEditor read store architecture instead of nonexistent fileInfo.arch', () => {
  assert.ok(
    !toolsBaseSrc.includes("const arch = app.store?.get?.('fileInfo')?.arch || '';"),
    'showPatchEditor must not read only fileInfo.arch',
  );
  assert.ok(
    !toolsBaseSrc.includes("const arch = String(app?.store?.get?.('fileInfo')?.arch || '').toLowerCase();"),
    'showDebugger must not read only fileInfo.arch',
  );
  const matches = toolsBaseSrc.match(/String\(app\?\.store\?\.get\?\.\('architecture'\)\s*\|\|\s*app\?\.store\?\.get\?\.\('fileInfo'\)\?\.arch\s*\|\|\s*''\)\.toLowerCase\(\)/g) || [];
  assert.equal(matches.length, 2, 'both showPatchEditor and showDebugger must resolve store architecture with lowercase normalization');
});

test('R2-T4-02: functionAnalysisUiRoute normalizes case and routes arm64e / ARM64 to legacy', () => {
  const mkApp = (arch, hasSemantic = true) => ({
    store: { get: (k) => (k === 'architecture' ? arch : null) },
    backend: hasSemantic ? { analyzeSemanticFunction() {} } : {},
  });

  assert.deepEqual(functionAnalysisUiRoute(mkApp('arm64')), { route: 'legacy' });
  assert.deepEqual(functionAnalysisUiRoute(mkApp('ARM64')), { route: 'legacy' });
  assert.deepEqual(functionAnalysisUiRoute(mkApp('arm64e')), { route: 'legacy' });
  assert.deepEqual(functionAnalysisUiRoute(mkApp('ARM64e')), { route: 'legacy' });
  assert.deepEqual(functionAnalysisUiRoute(mkApp('AARCH64')), { route: 'legacy' });
  assert.deepEqual(functionAnalysisUiRoute(mkApp('X86_64', true)), { route: 'canonical' });
  assert.deepEqual(functionAnalysisUiRoute(mkApp('RISCV64', true)), { route: 'canonical' });
  assert.deepEqual(functionAnalysisUiRoute(mkApp('x86_64', false)), { route: 'unsupported' });
  assert.deepEqual(functionAnalysisUiRoute(mkApp('mips', true)), { route: 'unsupported' });
  assert.match(toolsSrc, /arch === 'arm64' \|\| arch === 'arm64e' \|\| arch === 'aarch64'/);
});

test('R2-T4-03: child sheets return to parent via closeChildSheet instead of destroying the sheet chain', () => {
  assert.match(toolsBaseSrc, /function closeChildSheet\(child\)/);
  // Delete returns through the shared helper. Check both halves of the sequence.
  const detail = toolsBaseSrc.match(/^function showStructDetail\([^\n]*\) \{[\s\S]*?^\}/m)?.[0] ?? '';
  const deletion = detail.match(/button\(pick\('削除', 'Delete'\), [\s\S]*?^\s*\}\)\);/m)?.[0] ?? '';
  assert.match(detail, /const backToList = \(\) => \{\s*closeChildSheet\(sheet\);\s*onChange\(\);\s*\};/);
  assert.match(deletion, /backToList\(\);\s*toast\(pick\('削除しました', 'Struct deleted'\)\);/);
  assert.match(toolsBaseSrc, /onChange\?\.\(\);\s*closeChildSheet\(sheet\);\s*toast\(pick\('パッチを元に戻しました'/);
  assert.match(toolsBaseSrc, /onChange\?\.\(\);\s*closeChildSheet\(sheet\);\s*toast\(pick\('書き換えを登録しました/);
  assert.match(toolsBaseSrc, /closeChildSheet\(s\);\s*render\(\);\s*toast\(t\('plugins\.installed'\)\);/);
  assert.match(toolsBaseSrc, /closeChildSheet\(s\);\s*render\(\);\s*toast\(t\('plugins\.added', \{ n: res\.added\.length \}\)\);/);
});

test('R2-T4-04: showPatches goAddr and showPlugins URL import do not call close() before await', () => {
  assert.ok(
    !toolsBaseSrc.includes("sh.close();\n          const insn = await instructionAt(app, addr);"),
    'showPatches goAddr must not call sh.close() before awaiting instructionAt',
  );
  assert.ok(
    !toolsBaseSrc.includes("sh.close();\n        toast(t('plugins.fetching'));\n        const res = await app.plugins.installFromUrl"),
    'showPlugins URL import must not call sh.close() before awaiting installFromUrl',
  );
  assert.match(toolsBaseSrc, /closeChildSheet\(sh\);\s*showPatchEditor\(app,\s*addr,\s*null,\s*\{\s*onChange:\s*render\s*\}\);/);
  assert.match(toolsBaseSrc, /const res = await app\.plugins\.installFromUrl\(u\.value\.trim\(\)\);\s*if \(!sh\.root\.isConnected \|\| !sheet\.root\.isConnected\) return;/);
});

test('R2-T4-05: showPlugins runPlugin updates status hint on completion and catches rejections', () => {
  const start = toolsBaseSrc.indexOf('  function runPlugin(p) {');
  const end = toolsBaseSrc.indexOf("\n  const body = el('div');", start);
  assert.ok(start >= 0 && end > start, 'plugin runner scope must be present');
  const run = toolsBaseSrc.slice(start, end);
  assert.match(run, /const status = el\('div', 'hint', t\('plugins\.running'\)\);\s*status\.setAttribute\('role', 'status'\);\s*const out = el\('div', 'codeview small'\);\s*out\.setAttribute\('role', 'region'\);\s*out\.setAttribute\('aria-label', t\('plugins\.outputLabel'\)\);\s*out\.setAttribute\('tabindex', '0'\);\s*s\.body\.append\(status, out\);/);
  assert.match(run, /const finishStatus = \(label\) => \{\s*terminal = true;\s*status\.textContent = label \+ ' ' \+ t\('plugins\.outputEntries', \{ n: outputEntries \}\)\s*\+ \(outputEntries \? ' ' \+ t\('plugins\.outputScroll'\) : ''\);\s*\};/);
  assert.match(run, /app\.plugins\.run\(p\.id, print, \{ signal:controller\.signal \}\)\.then\(\(res\) => \{\s*if \(!isCurrent\(\)\) return;\s*if \(res\?\.error\) \{\s*finishStatus\(t\('plugins\.error'\)\);\s*write\('⚠ ' \+ \(res\.timedOut \? t\('plugins\.runTimeout'\) : res\.error\), true\);\s*\} else \{\s*finishStatus\(t\('plugins\.finished'\)\);\s*write\(t\('plugins\.done'\)\);\s*\}/);
  assert.match(run, /\}\)\.catch\(\(err\) => \{\s*if \(!isCurrent\(\)\) return;\s*finishStatus\(t\('plugins\.error'\)\);\s*write\('⚠ ' \+ userError\(err, t\('plugins\.runFailed'\)\), true\);/);
});

test('R2-T4-06: showPatchEditor commit and showPlugins install buttons guard against concurrent re-entry', () => {
  assert.match(toolsBaseSrc, /let committing = false;\s*async function commit\(/);
  assert.match(toolsBaseSrc, /if \(committing\) return;\s*committing = true;\s*try \{/);
  assert.match(toolsBaseSrc, /if \(installExampleBtn\.disabled\) return;\s*installExampleBtn\.disabled = true;/);
  assert.match(toolsBaseSrc, /if \(confirmBtn\.disabled\) return;\s*confirmBtn\.disabled = true;/);
});

test('R2-T4-07: showRename wraps kvRow inside list() instead of appending orphan <li> to sheet.body', () => {
  assert.ok(
    !toolsBaseSrc.includes("if (cur) sheet.body.append(kvRow(pick('いまの名前', 'Current name'), readableName(cur)));"),
    'showRename must not append kvRow directly to sheet.body',
  );
  assert.match(toolsBaseSrc, /if \(cur\) \{\s*const curList = list\(\);\s*curList\.append\(kvRow\(pick\('いまの名前', 'Current name'\), readableName\(cur\)\)\);\s*sheet\.body\.append\(curList\);\s*\}/);
});

test('R2-T4-08: showIl2cpp method row closes sheet before calling app.goToAddress', () => {
  assert.match(toolsBaseSrc, /if \(m\.address != null\) \{ sheet\.close\(\); app\.goToAddress\(m\.address, \{ announce: true \}\); \}/);
});

test('R2-T4-09: showPlugins file picker handles f.text() errors and checks sheet.root.isConnected', () => {
  assert.match(toolsBaseSrc, /try \{\s*const text = await f\.text\(\);\s*if \(!sheet\.root\.isConnected\) return;\s*confirmInstall\(text, f\.name\);\s*\} catch \(err\) \{/);
});
