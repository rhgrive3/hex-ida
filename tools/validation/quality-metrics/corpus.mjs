// All labels come from the fixture builders, the C++ source and its matched
// DWARF layout. Generate the complete assertion list even if analysis throws.
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { makeElf64Fixture, makeMachO64Fixture, makePe64Fixture } from '../../../tests/universal-binary.mjs';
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
    id: 'elf-x64', requiredWasm: ['main/binary', 'platform/function_seeds'],
    bytes: makeElf64Fixture(),
    expected: { 'format:loader': 'elf', 'architecture:cpu': 'x86_64', 'function:entry': 0x401000n,
      'symbol:entry': 'myfunc', 'type:myfunc': 'function', 'role:puts-import': true, 'role:myfunc-export': true },
  };
  yield {
    id: 'pe-x64', requiredWasm: ['main/binary', 'platform/function_seeds'],
    bytes: makePe64Fixture(),
    expected: { 'format:loader': 'pe', 'architecture:cpu': 'x86_64', 'function:entry': 0x140001000n,
      'symbol:iat': 'ExitProcess', 'role:import-library': 'KERNEL32.dll' },
  };
  yield {
    id: 'macho-arm64', supported: true, requiredWasm: ['main/binary', 'legacy/program_scan'],
    bytes: makeMachO64Fixture(),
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
    id: 'large-macho', supported: true, requiredWasm: ['main/strings', 'legacy/program_scan'],
    bytes: largeMachO(),
    expected: { 'strings:count': 2048, 'strings:last-offset': 8388576n },
  };
  yield {
    id: 'cxx-holdout', supported: true, requiredWasm: ['main/binary', 'legacy/function_discovery', 'legacy/program_scan', 'main/ida_lift'],
    bytes: new Uint8Array(readFileSync(holdout)),
    expected: { 'architecture:cpu': 'arm64', 'symbol:update': '_ZNK5Thing6updateEi',
      'type:receiver': true, 'type:health-width': 4, 'type:power-width': 4,
      'decompiler:health': true, 'decompiler:power': true, 'pinpoint:health': 8 },
  };
}
