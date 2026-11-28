import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { fileURLToPath } from 'node:url';

import { attributeEngine, cleanViewText, renderLines, PRODUCT_CLEAN_VIEW_OPTIONS } from '../../tools/validation/reexec/subject.mjs';
import { summarize, composeRecompileUnit, evaluatePresentation, gitIdentity } from '../../tools/validation/reexec/run.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');

test('engine attribution is exact: only a lone WASM result counts as wasm', () => {
  assert.equal(attributeEngine({ decompile_result_wasm: 1 }, {}), 'wasm');
  assert.equal(attributeEngine({}, { 'decompile_result:js': 1 }), 'js');
  assert.equal(attributeEngine({}, { 'decompile_result:canonical': 1 }), 'canonical');
  assert.equal(attributeEngine({}, {}), 'none');
  // Nested helper decompiles never make a JS result look like WASM.
  assert.equal(attributeEngine({ decompile: 3 }, { 'decompile_result:js': 1, 'decompile:wasm_status_2': 1 }), 'js');
  assert.equal(attributeEngine({ decompile_result_wasm: 1 }, { 'decompile_result:js': 1 }), 'ambiguous');
  assert.equal(attributeEngine({ decompile_result_wasm: 2 }, {}), 'ambiguous');
});

test('summary never credits JS-routed passes to WASM and keeps the frozen denominator', () => {
  const pass = { state: 'PASS' };
  const receipts = [
    { opt: 'O0', engine: 'wasm', original: { state: 'PASS' }, presentations: { raw: pass, clean: { state: 'COMPILE_FAIL' } } },
    { opt: 'O0', engine: 'js', original: { state: 'PASS' }, presentations: { raw: pass, clean: pass } },
  ];
  // Denominator 4: two cases have no receipt and therefore count as failures.
  const s = summarize({ receipts, denominator: 4, opts: ['O0'] });
  assert.equal(s.total.denominator, 4);
  assert.equal(s.total.raw.wasmPass, 1);
  assert.equal(s.total.raw.wasmReexecRate, 0.25);
  assert.equal(s.total.raw.productPass, 2);
  assert.equal(s.total.clean.wasmPass, 0);
  assert.equal(s.total.clean.productPass, 1);
  assert.equal(s.total.wasmCoverage, 0.25);
});

test('recompile unit is dataset headers + decompiled text + test driver, nothing else', () => {
  const task = { funcDep: '#include <stdio.h>', func: 'int func0(int x){return x;}', test: 'int main(){return func0(0);}' };
  const unit = composeRecompileUnit(task, 'int func0(int a1){return a1;}');
  assert.ok(unit.startsWith('#include <stdio.h>\n'));
  assert.ok(unit.includes('int func0(int a1){return a1;}'));
  assert.ok(unit.trimEnd().endsWith('int main(){return func0(0);}'));
  // The original solution must never leak into the recompiled unit.
  assert.ok(!unit.includes('int func0(int x){return x;}'));
});

test('empty decompiler output is NO_OUTPUT, never PASS', async () => {
  const r = await evaluatePresentation({ toolchain: {}, task: {}, text: '   ', dir: '/nonexistent', name: 'x' });
  assert.equal(r.state, 'NO_OUTPUT');
});

test('clean presentation uses the product pseudo-C tab options and row rendering', () => {
  assert.deepEqual({ ...PRODUCT_CLEAN_VIEW_OPTIONS }, { hideTypedefPrelude: false, elideDeadSpills: true, refineAppleSwift: true });
  assert.equal(renderLines([{ kind: 'code', indent: 1, text: 'return 0;' }, { kind: 'blank', text: 'x' }]), '    return 0;\n');
  const out = cleanViewText({ pseudocode: 'int f(void)\n{\n    return 0;\n}' });
  assert.match(out.code, /return 0;/);
});

test('dirty trees are never attested as a clean commit', () => {
  const id = gitIdentity(ROOT);
  if (id.dirty) assert.equal(id.sha, null);
  else assert.equal(id.sha, id.headSha);
});

test('frozen corpus matches its pinned source and denominator', () => {
  const bytes = fs.readFileSync(path.join(ROOT, 'benchmarks/public/humaneval-decompile/corpus.json'));
  const corpus = JSON.parse(bytes);
  assert.equal(corpus.schema, 'hex-reexec-corpus/v1');
  assert.equal(corpus.source.sha256, '9134d4b6f83d251bac6d1175fe0d1ae5c797b568a13ebd5deb6ac11e607f102c');
  assert.equal(corpus.source.license, 'CC0-1.0');
  assert.deepEqual(corpus.opts, ['O0', 'O1', 'O2', 'O3']);
  assert.equal(corpus.taskCount, 164);
  assert.equal(corpus.tasks.length, 164);
  assert.equal(new Set(corpus.tasks.map((t) => t.id)).size, 164);
  for (const t of corpus.tasks) {
    assert.equal(t.funcName, 'func0');
    assert.ok(t.func.includes('func0') && t.test.includes('main'));
  }
  assert.equal(createHash('sha256').update(bytes).digest('hex').length, 64);
});

test('top-level decompile records exactly one final-result engine counter', async () => {
  const telemetry = await import('../../js/core/wasm-telemetry.js');
  const { buildSemanticModel } = await import('../../js/blocks.js');
  const { decompile } = await import('../../js/decompile.js');
  const base = 0x100000000n;
  const raw = ['mov w0, #1', 'ret'].map((text, row) => {
    const p = text.indexOf(' ');
    return { row, address: base + BigInt(row * 4), mn: p < 0 ? text : text.slice(0, p), ops: p < 0 ? '' : text.slice(p + 1) };
  });
  const model = buildSemanticModel(raw, {
    startRow: 0, endRow: raw.length - 1,
    rowOfAddress: (a) => Number((BigInt(a) - base) / 4n),
    symbolFor: () => null, name: 'f',
  });
  telemetry.resetAllTelemetry();
  decompile(model, { _engine: 'js' });
  const calls = telemetry.getWasmCallCounts();
  const fallbacks = telemetry.getFallbackCounts();
  assert.equal(calls.decompile_result_wasm ?? 0, 0);
  assert.equal(fallbacks['decompile_result:js'], 1);
  assert.equal(attributeEngine(calls, fallbacks), 'js');
});
