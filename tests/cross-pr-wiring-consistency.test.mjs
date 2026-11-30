import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';

import { queryDeobfuscationCandidates } from '../js/symbolic/query/deobfuscation.js';
import { buildVirtualFolderTree } from '../js/analysis/virtual-tree.js';
import { buildSemanticNames } from '../js/analysis/semantic-namer.js';
import { explainDecompiledLine, withLineNotes } from '../js/decompiler/line-notes.js';
import { idaStyleLines } from '../js/decompiler/ida-style.js';
import { describeBinaryImage } from '../js/platform/describe.js';

test('symbolic/query/deobfuscation does not mutate frozen options from queryRecord()', async () => {
  await assert.rejects(
    () => queryDeobfuscationCandidates({ functionAddr: '0x1000', candidates: [] }),
    (err) => !(err instanceof TypeError && /read only property/i.test(err.message)),
  );
});

test('PluginHost guards uninitialized _removedIds safely', () => {
  const pluginsSrc = fs.readFileSync('js/plugins.js', 'utf8');
  assert.match(pluginsSrc, /this\._removedIds\?\.delete\(plugin\.id\)/);
  assert.match(pluginsSrc, /this\._removedIds\?\.has\(/);
  assert.match(pluginsSrc, /\(this\._removedIds \?\?= new Set\(\)\)\.add\(/);
});

test('virtual-tree buildVirtualFolderTree splits Windows backslash __FILE__ paths', () => {
  const vtSrc = fs.readFileSync('js/analysis/virtual-tree.js', 'utf8');
  assert.match(vtSrc, /text\.split\(\/\[\\\/\\\\\]\+\/\)/);
  const tree = buildVirtualFolderTree({
    functions: [{ va: 0x1000n, name: 'sub_1000' }],
    strings: [{ funcVa: 0x1000n, text: 'C:\\work\\AudioEngine\\Mixer.cpp' }],
  });
  assert.ok(tree && typeof tree === 'object');
});

test('semantic-namer maps Roles/Security folder to Security subject', () => {
  const vtSrc = fs.readFileSync('js/analysis/semantic-namer.js', 'utf8');
  assert.match(vtSrc, /\['security',\s*\{\s*ja:\s*'セキュリティ',\s*en:\s*'Security'\s*\}\]/);
  const res = buildSemanticNames({
    functions: [{ va: 0x1000n, name: 'sub_1000' }],
    virtualTree: {
      folders: [{ fullPath: 'Roles/Security', label: 'Security', members: [{ va: 0x1000n }] }],
    },
  });
  assert.ok(res && typeof res === 'object');
});

test('line-notes resolves global_XXXX string literals and withLineNotes forwards options', () => {
  const stringAt = (lit) => (lit === 'global_1A10' || lit === '0x1a10' || lit === 0x1a10n ? 'hello world' : null);
  const note = explainDecompiledLine('printf((const char *)&global_1A10, 21);', { stringAt });
  assert.ok(note && /hello world/.test(note.ja) && /hello world/.test(note.en));

  const out = withLineNotes([{ text: 'printf((const char *)&global_1A10, 21);', kind: 'stmt' }], 'en', { stringAt });
  assert.ok(out[0]?.note && /hello world/.test(out[0].note));
});

test('idaStyleLines assigns _origIdx: -1 to synthetic helper-collapse comment lines', () => {
  const lines = [
    { kind: 'sig', indent: 0, text: 'static int64_t helper_fn(void)', row: 0, addr: 0x1000n },
    { kind: 'punct', indent: 0, text: '{', row: 0, addr: 0x1000n },
    { kind: 'stmt', indent: 1, text: 'return 1;', row: 1, addr: 0x1004n },
    { kind: 'punct', indent: 0, text: '}', row: 2, addr: 0x1008n },
    { kind: 'sig', indent: 0, text: 'int64_t main_entry(void)', row: 3, addr: 0x2000n },
    { kind: 'punct', indent: 0, text: '{', row: 3, addr: 0x2000n },
    { kind: 'stmt', indent: 1, text: 'return helper_fn();', row: 4, addr: 0x2004n },
    { kind: 'punct', indent: 0, text: '}', row: 5, addr: 0x2008n },
  ];
  const styled = idaStyleLines(lines, { singleFunction: true, collapseHelpers: true });
  const styledLines = Array.isArray(styled) ? styled : styled?.lines || [];
  const helperNote = styledLines.find((l) => typeof l?.text === 'string' && /^\/\/ helper functions/i.test(l.text));
  assert.ok(helperNote, 'expected synthetic helper functions comment line');
  assert.equal(helperNote._origIdx, -1);
});

test('describeBinaryImage propagates image.relocations to slice.info.relocations', () => {
  const relocs = [{ address: 0x1000n, name: '_puts', type: 1 }];
  const fakeImage = {
    format: 'elf',
    architecture: 'arm64',
    bits: 64,
    littleEndian: true,
    entry: 0x1000n,
    sections: [{ name: '.text', vmAddr: 0x1000n, size: 0x100n, fileOffset: 0n, exec: true }],
    segments: [],
    symbols: [],
    imports: [],
    exports: [],
    relocations: relocs,
    summary() {
      return { format: 'elf', architecture: 'arm64', bits: 64, littleEndian: true, entry: 0x1000n };
    },
  };
  const described = describeBinaryImage(fakeImage);
  assert.deepEqual(described.slices[0].info.relocations, relocs);
});

test('WASM scratch scanners and callgraph-metrics fit inside 1.5 MiB HEX_ENGINE_SCRATCH_ARENA_BYTES', () => {
  const scannerOutKiB = [
    ['js/analysis/wasm-abi-scanner.js', 1],
    ['js/analysis/wasm-behavior-classifier.js', 1],
    ['js/analysis/wasm-const-table-scanner.js', 256],
    ['js/analysis/wasm-func-fingerprint.js', 1],
    ['js/analysis/wasm-jumptable-scanner.js', 192],
    ['js/analysis/wasm-objc-swift-scanner.js', 384],
    ['js/analysis/wasm-rmw-scanner.js', 320],
    ['js/analysis/wasm-vtable-scanner.js', 512],
    ['js/analysis/wasm-x86-64-rmw-scanner.js', 320],
    ['js/analysis/crypto-entropy.js', 64],
  ];
  for (const [file, outKiB] of scannerOutKiB) {
    const src = fs.readFileSync(file, 'utf8');
    const safeMatch = src.match(/const\s+WASM_SAFE_CHUNK_MAX\s*=\s*(\d+)\s*\*\s*1024/);
    const chunkMatch = src.match(/const\s+SCRATCH_CHUNK_MAX\s*=\s*(\d+)\s*\*\s*1024/);
    assert.ok(safeMatch || chunkMatch, `${file} must define WASM_SAFE_CHUNK_MAX or SCRATCH_CHUNK_MAX`);
    const inKiB = Number((safeMatch || chunkMatch)[1]);
    assert.ok(inKiB + outKiB <= 1536, `${file} inKiB(${inKiB}) + outKiB(${outKiB}) must be <= 1536 KiB`);
  }
  const cgSrc = fs.readFileSync('js/analysis/wasm-callgraph-metrics.js', 'utf8');
  const cgMatch = cgSrc.match(/const\s+SCRATCH_BUDGET_BYTES\s*=\s*([0-9_]+)/);
  assert.ok(cgMatch, 'wasm-callgraph-metrics.js must define SCRATCH_BUDGET_BYTES');
  const budget = Number(cgMatch[1].replace(/_/g, ''));
  assert.ok(budget <= 1_500_000, `SCRATCH_BUDGET_BYTES=${budget} must be <= 1_500_000`);
});

test('App lifecycle, CustomEvent guards, lastGoalContext reset, and provenance/AI context wiring contracts', () => {
  const appSrc = fs.readFileSync('js/app.js', 'utf8');
  assert.match(appSrc, /this\.lastGoalContext\s*=\s*null;/);
  assert.match(appSrc, /dispose\(\)\s*\{[\s\S]*?this\.v6\?\.dispose\?\.\(\);/);
  assert.match(appSrc, /selectSlice\([\s\S]*?this\._clearSaveError\(\);/);
  assert.match(appSrc, /readFunctionBytes\s*=\s*async\s*\(va,\s*size,\s*opts\s*=\s*null\)/);
  assert.match(appSrc, /getFunctionAnchors\s*=\s*async\s*\(fnOrVa,\s*maybeFn,\s*opts\s*=\s*null\)/);

  const pbSrc = fs.readFileSync('js/ui/product-base.js', 'utf8');
  assert.match(pbSrc, /ensureFunctions/);
  assert.match(pbSrc, /\.sheet:not\(\.parked\),\s*\.menu,\s*\.dialog/);
  assert.match(pbSrc, /Array\.isArray\(objcMethods\.classes\)/);
  assert.match(pbSrc, /vtableVas\?\.\[0\]\?\.va/);

  const ctxSrc = fs.readFileSync('js/ai/ui/hex-context-query-base.js', 'utf8');
  assert.match(ctxSrc, /functionTopologyRevision/);
  assert.match(ctxSrc, /symbols\?\.gen/);
});
