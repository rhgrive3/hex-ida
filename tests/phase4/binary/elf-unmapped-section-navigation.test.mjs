// Regression: ordinary GCC/Clang AArch64 ELF files with DWARF.
//
// 1. Non-allocated sections (.debug_*, .comment, .symtab ...) are listed as
//    viewer regions with vmAddr 0 and no r/w/x permission. Address lookups used
//    `regions.find(contains)` and resolved a code address such as `main`
//    (0x18d0) to `.debug_info` (0..0xb2bb), so opening a function from the
//    Explorer showed DWARF bytes in the Hex view instead of code.
// 2. Every such file also raised the warning "ELF AArch64 mapping symbol $d is
//    not inside a mapped executable section" and was marked partial, although
//    `$d` markers in .rodata/.eh_frame/.comment are normal toolchain output.
// 3. Every binary with thread-local storage warned that `.tbss` (SHF_TLS
//    NOBITS, the TLS zero-fill template) is inconsistent with PT_LOAD.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { parseELF } from '../../../js/binary/index.js';
import { isMappedRegion, regionContainingAddress } from '../../../js/binary/region-lookup.js';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../..');
const FIXTURE = path.join(ROOT, 'benchmarks/public/codefuse-arm64/inputs/7e572efce9a9d351dd239448e317e9135c09e459c23cd8ad6c44e7afba2f2b9b.bin');

const region = (name, vmAddr, size, perms) => ({ id: name, name, vmAddr, size, zerofill: false, ...perms });
const UNMAPPED = { read: false, write: false, exec: false };
const TEXT = { read: true, write: false, exec: true };

test('address lookup prefers the mapped region over an unmapped section at vmAddr 0', () => {
  const regions = [
    region('.debug_info', 0n, 0xb2bbn, UNMAPPED),
    region('.comment', 0n, 0x2bn, UNMAPPED),
    region('.text', 0x1800n, 0xd88n, TEXT),
  ];
  assert.equal(regionContainingAddress(regions, 0x18d0n)?.name, '.text');
  assert.equal(regionContainingAddress(regions, '0x18d0')?.name, '.text');
  // Only an unmapped region covers this address: it is still reachable.
  assert.equal(regionContainingAddress(regions, 0x10n)?.name, '.debug_info');
  assert.equal(regionContainingAddress(regions, 0x100000n), null);
  assert.equal(regionContainingAddress(regions, 0x18d0n, (r) => r.name !== '.text')?.name, '.debug_info');
});

test('mapped-region classification keeps formats without permission flags and zero-fill', () => {
  assert.equal(isMappedRegion({ vmAddr: 0x1000n, size: 4n, exec: true }), true);
  assert.equal(isMappedRegion({ vmAddr: 0x1000n, size: 4n, zerofill: true, read: false, write: false, exec: false }), true);
  assert.equal(isMappedRegion(region('.debug_line', 0n, 4n, UNMAPPED)), false);
  assert.equal(isMappedRegion(null), false);
});

test('UI navigation code does not resolve addresses with a first-match region scan', () => {
  const firstMatch = /regions[^;\n]*\.find\(\s*\(?\s*r\s*\)?\s*=>[^;\n]*>=\s*r\.vmAddr/;
  for (const file of ['js/app.js', 'js/ui/product-base.js', 'js/ui/product-hardened.js', 'js/panels-base.js', 'js/script.js', 'js/runtime/app-runtime.js']) {
    const source = fs.readFileSync(path.join(ROOT, file), 'utf8');
    assert.doesNotMatch(source, firstMatch, `${file} must use regionContainingAddress()`);
  }
});

test('a normal AArch64 ELF with $d markers in data and non-alloc sections is not partial', { skip: fs.existsSync(FIXTURE) ? false : 'fixture missing' }, async () => {
  const bytes = fs.readFileSync(FIXTURE);
  const image = await parseELF(new Uint8Array(bytes).buffer);
  const warnings = (image.warnings || []).map((w) => String(w?.message ?? w));
  assert.deepEqual(warnings.filter((w) => /mapping symbol/.test(w)), []);
});

test('the public AArch64 corpus parses without false mapping-symbol or .tbss warnings', async () => {
  const dir = path.join(ROOT, 'benchmarks/public/codefuse-arm64/inputs');
  if (!fs.existsSync(dir)) return;
  let parsed = 0;
  let withTbss = 0;
  for (const name of fs.readdirSync(dir).sort()) {
    const bytes = fs.readFileSync(path.join(dir, name));
    if (bytes.length < 4 || bytes.readUInt32BE(0) !== 0x7f454c46) continue;
    const image = await parseELF(new Uint8Array(bytes).buffer);
    parsed++;
    if ((image.sections || []).some((s) => s.name === '.tbss')) withTbss++;
    const false_ = (image.warnings || []).map((w) => String(w?.message ?? w))
      .filter((w) => /mapping symbol|\(\.tbss\)/.test(w));
    assert.deepEqual(false_, [], name);
  }
  assert.ok(parsed > 0);
  assert.ok(withTbss > 0, 'corpus must still contain TLS binaries');
});
