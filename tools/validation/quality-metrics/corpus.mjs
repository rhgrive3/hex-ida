// All labels come from the fixture builders, the C++ source and its matched
// DWARF layout. Generate the complete assertion list even if analysis throws.
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { makeElf64Fixture, makeMachO64Fixture, makePe64Fixture } from '../../../tests/universal-binary.mjs';
import { openProduct } from '../public-benchmark/product-host.mjs';
import { closeNodeWorkers } from '../public-benchmark/node-worker.mjs';
import { cxxMemberIndexForApp } from '../../../js/analysis/query/app-adapter.js';
import { pinpointField } from '../../../js/pinpoint.js';
import { parseGoal } from '../../../js/goals.js';

const holdout = fileURLToPath(new URL('../../../tests/fixtures/cxx-dwarf-holdout/holdout.stripped.elf', import.meta.url));

function largeMachO() {
  const bytes = new Uint8Array(8 * 1024 * 1024);
  bytes.set(makeMachO64Fixture());
  const view = new DataView(bytes.buffer);
  // Extend __TEXT's virtual and file mappings, leaving __text unchanged.
  view.setBigUint64(32 + 32, BigInt(bytes.length), true);
  view.setBigUint64(32 + 48, BigInt(bytes.length), true);
  const marker = new TextEncoder().encode('quality-scale-marker');
  for (let end = 4096; end <= bytes.length; end += 4096) bytes.set(marker, end - 32);
  return bytes;
}

export function* corpus() {
  yield {
    id: 'elf-x64', bytes: makeElf64Fixture(),
    expected: { 'format:loader': 'elf', 'architecture:cpu': 'x86_64', 'function:entry': 0x401000n,
      'symbol:entry': 'myfunc', 'type:myfunc': 'function', 'role:puts-import': true, 'role:myfunc-export': true },
  };
  yield {
    id: 'pe-x64', bytes: makePe64Fixture(),
    expected: { 'format:loader': 'pe', 'architecture:cpu': 'x86_64', 'function:entry': 0x140001000n,
      'symbol:iat': 'ExitProcess', 'role:import-library': 'KERNEL32.dll' },
  };
  yield {
    id: 'macho-arm64', bytes: makeMachO64Fixture(),
    expected: { 'format:loader': 'macho', 'architecture:cpu': 'arm64', 'function:entry': 0x100000300n,
      'function:second': 0x100000310n, 'function:interior': false },
  };
  yield {
    id: 'truncated-pe', bytes: makePe64Fixture().slice(0, 0x90),
    expected: { 'input:rejection': 'invalid PE signature' },
  };
  const malformed = makeMachO64Fixture();
  new DataView(malformed.buffer).setUint32(20, 0xffffffff, true);
  yield {
    id: 'malformed-macho', bytes: malformed,
    expected: { 'input:rejection': 'Mach-O load commands exceed file' },
  };
  yield {
    id: 'large-macho', bytes: largeMachO(),
    expected: { 'strings:count': 2048, 'strings:last-offset': 8388576n },
  };
  yield {
    id: 'cxx-holdout', bytes: new Uint8Array(readFileSync(holdout)),
    expected: { 'architecture:cpu': 'arm64', 'symbol:update': '_ZNK5Thing6updateEi',
      'type:receiver': true, 'type:health-width': 4, 'type:power-width': 4,
      'decompiler:health': true, 'decompiler:power': true, 'pinpoint:health': 8 },
  };
}

export function observeImage(image, result) {
  const nameAt = address => result.names[result.addrs.indexOf(address)];
  return {
    'format:loader': image.format, 'architecture:cpu': image.arch,
    'function:entry': result.funcs.find(address => address === image.entrypoint),
    'function:second': result.funcs[1], 'function:interior': result.funcs.includes(0x100000304n),
    'symbol:entry': nameAt(image.entrypoint), 'symbol:iat': nameAt(0x140002060n), 'symbol:update': nameAt(0x2102a8n),
    'type:myfunc': image.symbols.find(s => s.name === 'myfunc')?.kind,
    'role:puts-import': image.imports.some(s => s.name === 'puts'),
    'role:myfunc-export': image.exports.some(s => s.name === 'myfunc'),
    'role:import-library': image.imports.find(s => s.name === 'ExitProcess')?.library,
  };
}

export async function observeHoldout(measure, observations) {
  let product;
  try {
    product = await measure('workerAnalysis', () => openProduct(holdout));
    if (product.unsupported) throw new Error(product.reason);
    const { app, query } = product;
    const output = await measure('decompile', async () =>
      query.decompile(await query.snapshot(), 0x2102a8n, { profile: 'fast' }));
    const code = output.value?.pseudocode ?? '';
    observations['type:receiver'] = /\bThing\s*\*\s*this\b/.test(code);
    observations['decompiler:health'] = /this->field_0x0*8\b/.test(code);
    observations['decompiler:power'] = /this->field_0x0*c\b/i.test(code);
    const cxxFields = cxxMemberIndexForApp(app);
    const fields = [...(cxxFields?.classes.values() ?? [])].flatMap(cls => cls.ivars);
    observations['type:health-width'] = fields.find(f => f.offset === 8)?.size;
    observations['type:power-width'] = fields.find(f => f.offset === 12)?.size;
    const answer = await measure('pinpoint', () =>
      pinpointField({ goal: parseGoal('health'), fields: app.fields, cxxFields, limit: 400 }));
    // An ambiguous list makes no claim about which member is health.
    observations['pinpoint:health'] = ['none', 'ambiguous'].includes(answer.verdict) ? 'unknown' : answer.top?.offset;
    return output.status?.completeness === 'complete';
  } finally {
    if (product?.close) await product.close();
    else await closeNodeWorkers();
  }
}
