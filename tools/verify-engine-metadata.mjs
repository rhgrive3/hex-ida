// Optional offline integration test. See docs/ENGINE_METADATA.md for pinned inputs.
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { parsePE } from '../js/binary/pe.js';
import { analysisFromBinaryImage } from '../js/platform/analysis-result.js';
import { regionsForImage } from '../js/platform/describe.js';
import { SymbolIndex } from '../js/symbols.js';
import { UnrealMetadataProvider } from '../js/metadata/unreal.js';
import { bindUnrealMethods } from '../js/metadata/unreal-bindings.js';
import { enginePdbLayouts } from '../js/metadata/engine-pdb.js';
import { engineTypes } from '../js/metadata/engine-layouts.js';
import { parseMetadataAuto, parseMetadataAutoAsync } from '../js/il2cpp.js';

const root = process.argv[2];
assert.ok(root, 'Pass the local fixture directory as argument');
const input = (project, file) => readFileSync(join(root, project, file));
for (const [project, typeCount, methodCount, fieldCount] of [
  ['Lumos', 2470, 13843, 9131],
  ['unity-react-native-demo', 3187, 19794, 12658],
]) {
  const bytes = input(project, 'global-metadata.dat');
  const meta = parseMetadataAuto(bytes);
  assert.deepEqual((await parseMetadataAutoAsync(bytes)).fields, meta.fields);
  assert.deepEqual([meta.classes.length, meta.methods.length, meta.fields.length], [typeCount, methodCount, fieldCount]);
  const native = input(project, 'Il2CppMetadataRegistration.c').toString();
  assert.equal(Number(/(\d+),\s*g_FieldOffsetTable,/.exec(native)[1]), typeCount);
  console.log(project, typeCount, methodCount, fieldCount, Math.round(meta.parseBudget.elapsedMs), 'ms');
  if (project !== 'Lumos') continue;
  const byType = Map.groupBy(meta.fields, field => field.classIndex);
  const checked = new Set();
  let matched = 0;
  for (const suffix of ['', '1']) {
    const text = input(project, 'Il2CppCompilerCalculateTypeValues' + suffix + '.cpp').toString();
    for (const [, id, count, body] of text.matchAll(/g_FieldOffsetTable(\d+)\[(\d+)\]\s*=\s*\{([^}]+)\}/g)) {
      const fields = byType.get(Number(id));
      assert.equal(fields.length, Number(count));
      checked.add(Number(id));
      for (const [i, line] of body.trim().split('\n').entries()) {
        const name = /get_offset_of_(\w+)_\d+\(\)/.exec(line)?.[1];
        if (!name) continue;
        const escaped = fields[i].name.replace(/^[0-9]|[^a-zA-Z0-9_]/g, c => 'U' + c.charCodeAt(0).toString(16).toUpperCase());
        assert.equal(name, escaped);
        matched++;
      }
    }
  }
  assert.equal(checked.size, byType.size);
  assert.equal(matched, 5268);
  console.log('Lumos field tables', checked.size, 'named accessors', matched);
}

for (const [project, dll, source, owner, count] of [
  ['TinyFileDialogsUE4', 'UE4Editor-TinyFileDialogs', 'TinyFileDialogsLib', 'UTinyFileDialogsLib', 6],
  ['Unreal_Engine_SerialCOM_Plugin', 'UnrealEditor-SERIALCOM', 'SerialCom', 'USerialCom', 25],
]) {
  const binary = input(project, dll + '.dll');
  const image = parsePE(binary);
  const symbols = new SymbolIndex({ ...analysisFromBinaryImage(image), regions: regionsForImage(image) });
  const provider = new UnrealMetadataProvider({ symbols: symbols.names, symbolAddresses: symbols.addrs });
  const { records, names } = bindUnrealMethods(provider, symbols);
  const text = input(project, source + '.gen.cpp').toString();
  const pattern = new RegExp('Z_Construct_UFunction_' + owner + '_(\\w+)\\(', 'g');
  const expected = new Set([...text.matchAll(pattern)].map(m => owner + '::' + m[1]));
  assert.equal(expected.size, count);
  assert.deepEqual(new Set(names.values()), expected);
  const functions = new Map(symbols.functionList().map(f => [f.addr, f.name]));
  for (const { name, body } of records.filter(r => r.body != null)) {
    assert.equal(functions.get(body), name);
    assert.equal(symbols.nameAt(body), name);
    assert.ok(symbols.originalExact(body).name.startsWith('?' + name.split('::')[1] + '@' + owner + '@@'));
  }
  console.log(project, names.size, 'native functions');
  if (owner !== 'USerialCom') continue;
  const pdb = input(project, dll + '.pdb');
  const wanted = new Set([owner]);
  const layouts = enginePdbLayouts(binary, pdb, wanted);
  const [layout] = engineTypes({ records }, layouts).find(t => t.name === owner).layouts;
  assert.equal(layout.byteSize, 88);
  assert.deepEqual(layout.fields.map(f => f.offset), [48, 56, 64, 72, 80, 84]);
  const header = input(project, 'SerialCom.h').toString();
  for (const field of layout.fields) assert.ok(header.includes(field.name + ';'));
  console.log(owner, layout.byteSize, 'bytes', layout.fields.length, 'members');
  const other = input('TinyFileDialogsUE4', 'UE4Editor-TinyFileDialogs.dll');
  assert.throws(() => enginePdbLayouts(other, pdb, wanted), /mismatch/);
}

if (process.argv[3]) {
  const { parseMachO } = await import('../js/binary/macho.js');
  const { describeBinaryImage } = await import('../js/platform/describe.js');
  const { collectInvestigationRtti } = await import('../js/analysis/investigation-rtti.js');
  const { inferCocos2d, cocosVirtualTargets } = await import('../js/metadata/cocos2d.js');
  const { createHash } = await import('node:crypto');
  const bytes = readFileSync(process.argv[3]);
  assert.equal(createHash('sha256').update(bytes).digest('hex'), 'b722a2a9c5162eb1a9972e8636ea94f00ba7cb5674c3352ab3247a2ec79431b8');
  const image = parseMachO(bytes);
  const slice = describeBinaryImage(image).slices[0];
  const state = { regions: slice.regions, architecture: image.arch };
  const symbols = new SymbolIndex({ ...analysisFromBinaryImage(image), regions: state.regions });
  const { rtti, truncated } = await collectInvestigationRtti({
    backend: { file: new Blob([bytes]) }, image, store: { get: k => state[k] }, currentSlice: () => slice,
  }, { symbols });
  const strings = [];
  for (const match of bytes.toString('latin1').matchAll(/[ -~]{5,}/g)) {
    if (match[0].includes('cocos2d')) strings.push(match[0]);
  }
  // Exercise the real owner and slot, with no action strings supplied.
  const { buildSemanticNames } = await import('../js/analysis/semantic-namer.js');
  const cards = buildSemanticNames({ cxxRtti: rtti }).byFunction;
  const coinNames = new Map();
  for (const cls of rtti.classes) {
    if (!/^Game::System::Coin::(Abstruct|Default|CountOnly)$/.test(cls.className)) continue;
    for (const { fnVa } of cls.methods) {
      const card = cards.get(fnVa);
      if (card?.ownerClass?.startsWith('Game::System::Coin::')) coinNames.set(fnVa, card.naming.nameEn);
    }
  }
  assert.equal(coinNames.get(0x1001a5384n), 'Coin_Abstruct_vfunc_9');
  assert.equal(coinNames.size, 22);
  assert.equal(new Set(coinNames.values()).size, coinNames.size);
  console.log('bainary-test Coin', coinNames.size, 'distinct virtual function labels');

  // REG-BODY-ACTION. Derive ranges from all starts, including non-virtual
  // methods, so a missing boundary cannot borrow the next method's body.
  const { normalizeFunctions } = await import('../js/analysis/wasm-xref-linker.js');
  const { classifyTinyFunctions } = await import('../js/analysis/tiny-func-classifier.js');
  const { autoTree } = await import('../js/analysis/auto-tree-wasm.js');
  const text = image.sections.find(s => s.name === '__text');
  const functions = normalizeFunctions(symbols, text.address + text.fileSize);
  const codeBytes = bytes.subarray(Number(text.fileOffset), Number(text.fileOffset + text.fileSize));
  const expected = new Map([
    ['Coin_Abstruct_vfunc_11', 'getCoinField_Abstruct_v11'],
    ['Coin_CountOnly_vfunc_9', 'returnImmediately_Coin_CountOnly_v9'],
  ]);
  for (const autoWasm of process.env.HEX_ENGINE === 'js' ? [false] : [false, true]) {
    const tinyFunctions = classifyTinyFunctions({ autoWasm, functions, codeBytes, textVa: text.address, arch: image.arch });
    const inferred = buildSemanticNames({ autoWasm, autoTree, cxxRtti: rtti, tinyFunctions }).byFunction;
    const changed = new Map();
    const labels = new Set();
    for (const [va, before] of coinNames) {
      const after = inferred.get(va).naming.nameEn;
      labels.add(after);
      if (before !== after) changed.set(before, after);
    }
    assert.deepEqual(changed, expected);
    assert.equal(labels.size, coinNames.size);
    const counts = new Map();
    for (const [va, card] of inferred) {
      if (cards.get(va)?.naming.nameEn === card.naming.nameEn) continue;
      const kind = tinyFunctions.byAddress.get(va)?.kind;
      assert.ok(kind && card.naming.reasons.some(reason => reason.startsWith('関数本体')));
      counts.set(kind, (counts.get(kind) ?? 0) + 1);
    }
    assert.deepEqual(Object.fromEntries(counts), { getter: 1736, setter: 970, 'const-ret': 908, 'ret-only': 4396 });
    console.log('bainary-test Coin body labels', autoWasm ? 'WASM' : 'JS', [...changed.values()]);
    console.log('bainary-test body labels across all recovered classes', Object.fromEntries(counts));
  }

  // REG-CONDITION-FLOW. Compare against the pinned RTTI-only baseline
  // above. No strings, reference answers or per-game rules enter the scan.
  if (process.env.HEX_ENGINE !== 'js') {
    const { conditionFlowSteps } = await import('../js/analysis/condition-flow-wasm.js');
    const { autoXref } = await import('../js/analysis/auto-xref-wasm.js');
    const { runSteps } = await import('../js/core/steps.js');
    const ranges = autoXref.normalize(symbols, text.address + text.fileSize);
    const started = performance.now();
    const conditionFlows = runSteps(conditionFlowSteps(ranges, codeBytes, text.address, image.arch, image.sections, rtti));
    const ms = Math.round(performance.now() - started);
    const tinyFunctions = classifyTinyFunctions({ autoWasm: true, functions: ranges, codeBytes,
      textVa: text.address, arch: image.arch });
    const withFlow = buildSemanticNames({ autoWasm: true, autoTree, cxxRtti: rtti, conditionFlows, tinyFunctions }).byFunction;
    const coinFlow = conditionFlows.get(0x1001a5384n);
    assert.equal(coinFlow?.callWhen, 'unequal');
    assert.equal(coinFlow.indirect, 33);
    assert.equal(coinFlow.virtualSites, 0);
    assert.ok(withFlow.get(0x1001a5384n).naming.reasons.some(s => s.includes('一致しない')));
    console.log('bainary-test Coin condition evidence', coinFlow);
    const seen = new Map();
    for (const [va, summary] of conditionFlows) {
      const before = cards.get(va)?.naming.nameEn;
      if (before == null) continue;
      const after = withFlow.get(va).naming;
      if (before !== after.nameEn) seen.set(before, [after.nameEn, summary.predicates, summary.sites]);
    }
    assert.deepEqual(seen, new Map([
      ['Coin_Abstruct_vfunc_9', ['checkCoinConditions_Abstruct_v9', 4, 6]],
      ['Medal_Default_vfunc_8', ['checkMedalConditions_Default_v8', 5, 9]],
    ]));
    assert.equal(new Set([...coinNames.keys()].map(va => withFlow.get(va).naming.nameEn)).size, 22);
    console.log('bainary-test condition flows', [...seen.values()], ms, 'ms');
  }

  const report = inferCocos2d(rtti.classes, strings);
  assert.equal(report.version, '2.2.6');
  assert.deepEqual(report.paths, ['2.2.6']);
  const layers = report.rows.filter(r => r.role === 'Layer');
  assert.ok(layers.some(r => !r.name.startsWith('cocos2d::')));
  const layer = layers.find(r => r.name === 'cocos2d::CCLayer');
  const targets = cocosVirtualTargets(layer.cls, symbols);
  assert.ok(targets.length > 0);
  console.log('bainary-test', { version: report.version, truncated, rows: report.rows.length,
    layers: layers.length, layerSlots: targets.length });
}
