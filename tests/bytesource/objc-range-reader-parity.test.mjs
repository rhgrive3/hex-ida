import test from 'node:test';
import assert from 'node:assert/strict';
import { open, readFile, stat } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { openBinarySource } from '../../js/binary/index.js';
import { describeBinaryImage } from '../../js/platform/describe.js';
import { RangeReader } from '../../js/bytesource/range-reader.js';
import {
  resolveStrippedObjcMethods,
  resolveStrippedObjcMethodsFromReader,
} from '../../js/analysis/apple/objc-method-resolver.js';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const REAL_DIR = path.join(ROOT, 'tests', '.real-fixtures');

async function exists(p) {
  try { await stat(p); return true; } catch { return false; }
}

for (const name of ['battlecats', 'bainary-test', 'YWP']) {
  test(`WO-5 L3: resolveStrippedObjcMethodsFromReader parity & bounded memory on ${name}`, async () => {
    const filePath = path.join(REAL_DIR, name);
    // Registry lane nightly declares needs: fixtures:large. A missing fixture fails closed.
    assert.ok(await exists(filePath), `real fixture missing: ${filePath} (run npm run fixtures:large)`);
    const info = await stat(filePath);
    const fh = await open(filePath, 'r');
    const reader = RangeReader.fromFileHandle(fh, info.size);
    try {
      const image = await openBinarySource(reader.toByteSource(), {
        ranges: { pageSize: 64 * 1024, maxPageSize: 2 * 1024 * 1024, maxCachedBytes: 64 * 1024 * 1024, maxReads: 4096 },
      });
      const desc = describeBinaryImage(image, { name });
      const sl = desc.slices?.[0] || null;
      const allRegions = sl?.regions || [];
      const textRegion = allRegions.find((r) => r.section === '__text' && r.size > 0n) || allRegions.find((r) => r.exec && r.size > 0n) || null;
      const imageBase = sl?.info?.textVM != null ? BigInt(sl.info.textVM) : (textRegion ? (BigInt(textRegion.vmAddr) & ~0xfffn) : 0x100000000n);
      const sections = allRegions.map((r) => ({
        name: r.section || r.name || '',
        segname: r.segment || '',
        addr: BigInt(r.vmAddr ?? 0n),
        size: BigInt(r.size ?? 0n),
        offset: Number(r.fileOffset ?? 0),
        exec: !!r.exec,
        zerofill: !!r.zerofill,
      }));
      const execRegs = allRegions.filter((r) => r.exec && r.size > 0n);
      const textLo = execRegs.length ? execRegs.reduce((m, r) => (BigInt(r.vmAddr) < m ? BigInt(r.vmAddr) : m), BigInt(execRegs[0].vmAddr)) : 0n;
      const textHi = execRegs.length ? execRegs.reduce((m, r) => { const e = BigInt(r.vmAddr) + BigInt(r.size); return e > m ? e : m; }, 0n) : 0n;
      const pointerFormat = sl?.info?.pointerFormat ?? sl?.pointerFormat ?? 6;

      reader.clear();
      const rr = await resolveStrippedObjcMethodsFromReader({
        reader, sections, imageBase, textLo, textHi, pointerFormat, stripPac: true,
      });
      const fullBytes = new Uint8Array(await readFile(filePath));
      const full = resolveStrippedObjcMethods({
        bytes: fullBytes, sections, imageBase, textLo, textHi, pointerFormat, stripPac: true,
      });

      assert.equal(rr.classes.length, full.classes.length, `${name}: classes count mismatch`);
      assert.equal(rr.stats.classListCount, full.stats.classListCount, `${name}: classListCount mismatch`);
      assert.equal(rr.stats.catListCount, full.stats.catListCount, `${name}: catListCount mismatch`);
      assert.equal(rr.classSymbols.size, full.classSymbols.size, `${name}: classSymbols count mismatch`);

      assert.equal(rr.methodsByIMP.size, full.methodsByIMP.size, `${name}: exact methodsByIMP count`);
      // Bidirectional parity: every full-file IMP exists in RangeReader output and vice versa
      for (const [imp, infoFull] of full.methodsByIMP) {
        assert.deepEqual(rr.methodsByIMP.get(imp), infoFull, `${name}: missing/mismatched IMP 0x${imp.toString(16)} in RangeReader output`);
      }
      for (const [imp, infoRr] of rr.methodsByIMP) {
        assert.ok(full.methodsByIMP.has(imp), `${name}: unexpected rr-only IMP 0x${imp.toString(16)}`);
        assert.deepEqual(infoRr, full.methodsByIMP.get(imp), `${name}: reverse parity mismatch at 0x${imp.toString(16)}`);
      }

      // Must NOT read whole file (skips __text)
      assert.ok(rr.stats.readerBytesRead < info.size * 0.5, `${name}: actual read bytes (${rr.stats.readerBytesRead}) must be < 50% of file (${info.size})`);
    } finally {
      await reader.close();
      await fh.close();
    }
  });
}

test('WO-5 L3: resolveStrippedObjcMethodsFromReader works on >64 MiB virtual file without size cap', async () => {
  const VIRTUAL_SIZE = 170 * 1024 * 1024;
  const META_OFF = 160 * 1024 * 1024;
  const metaBuf = new Uint8Array(4096);
  const reader = new RangeReader({
    size: VIRTUAL_SIZE,
    readRaw: async (offset, length) => {
      const out = new Uint8Array(length);
      if (offset >= META_OFF && offset + length <= META_OFF + metaBuf.byteLength) {
        out.set(metaBuf.subarray(offset - META_OFF, offset - META_OFF + length));
      }
      return out;
    },
  });
  const sections = [
    { name: '__text', segname: '__TEXT', addr: 0x100004000n, size: 150n * 1024n * 1024n, offset: 0x4000, exec: true },
    { name: '__objc_classlist', segname: '__DATA_CONST', addr: 0x10a000000n, size: 64n, offset: META_OFF, exec: false },
  ];
  const res = await resolveStrippedObjcMethodsFromReader({
    reader,
    sections,
    imageBase: 0x100000000n,
    textLo: 0x100004000n,
    textHi: 0x109604000n,
  });
  assert.equal(res.completeness, 'complete');
  assert.equal(res.truncated, false);
  assert.equal(res.reasons.length, 0);
  assert.ok(res.stats.packedBytes <= 4096, 'must not read 150 MiB __text');
  assert.ok(reader.stats().bytesRead <= 64 * 1024, 'must read at most 1 page (64 KiB) from 170 MiB file');
});

test('WO-5: demand paging recovers a class and method beyond a 64 MiB metadata section', async () => {
  const size = 170 * 1024 * 1024;
  const dataOff = 4 * 1024 * 1024;
  const dataSize = 100 * 1024 * 1024;
  const listOff = 128 * 1024;
  const dataVa = 0x110000000n;
  const textVa = 0x100004000n;
  const classVa = dataVa + 95n * 1024n * 1024n;
  const classOff = dataOff + Number(classVa - dataVa);
  const roVa = classVa + 0x100n;
  const methodVa = classVa + 0x200n;
  const nameVa = classVa + 0x300n;
  const selVa = classVa + 0x400n;
  const imp = textVa + 0x100n;
  const list = new Uint8Array(8);
  new DataView(list.buffer).setBigUint64(0, classVa, true);
  const data = new Uint8Array(0x500);
  const dv = new DataView(data.buffer);
  dv.setBigUint64(32, roVa, true);
  dv.setBigUint64(0x100 + 24, nameVa, true);
  dv.setBigUint64(0x100 + 32, methodVa, true);
  dv.setUint32(0x200, 24, true);
  dv.setUint32(0x204, 1, true);
  dv.setBigUint64(0x208, selVa, true);
  dv.setBigUint64(0x218, imp, true);
  data.set(new TextEncoder().encode('LargeClass\0'), 0x300);
  data.set(new TextEncoder().encode('performAction\0'), 0x400);
  const chunks = [[listOff, list], [classOff, data]];
  const reader = new RangeReader({
    size,
    async readRaw(off, length) {
      const out = new Uint8Array(length);
      for (const [start, bytes] of chunks) {
        const lo = Math.max(start, off), hi = Math.min(start + bytes.length, off + length);
        if (lo < hi) out.set(bytes.subarray(lo - start, hi - start), lo - off);
      }
      return out;
    },
  }, { maxCachedBytes: 128 * 1024 });
  const sections = [
    { name: '__text', segname: '__TEXT', addr: textVa, size: 4096n, offset: 0x4000, exec: true },
    { name: '__objc_classlist', segname: '__DATA_CONST', addr: 0x108000000n, size: 8n, offset: listOff },
    { name: '__data', segname: '__DATA', addr: dataVa, size: BigInt(dataSize), offset: dataOff },
  ];
  const opts = { sections, imageBase: 0x100000000n, textLo: textVa, textHi: textVa + 4096n };
  const result = await resolveStrippedObjcMethodsFromReader({ ...opts, reader });
  assert.equal(result.completeness, 'complete');
  assert.equal(result.classes.length, 1);
  assert.equal(result.classes[0].className, 'LargeClass');
  assert.equal(result.methodsByIMP.get(imp)?.selector, 'performAction');
  assert.equal(result.stats.packedBytes, 0);
  assert.ok(result.stats.readerBytesRead <= 128 * 1024);
  const compact = new Uint8Array(0x2000);
  compact.set(list, 0x100);
  compact.set(data, 0x1000);
  const compactSections = [
    { ...sections[0], offset: 0, size: 0x100n },
    { ...sections[1], offset: 0x100 },
    { ...sections[2], addr: classVa, offset: 0x1000, size: BigInt(data.length) },
  ];
  const full = resolveStrippedObjcMethods({ ...opts, bytes: compact, sections: compactSections });
  assert.deepEqual(result.classes, full.classes);
  assert.deepEqual(result.methodsByIMP, full.methodsByIMP);
  assert.deepEqual(result.classSymbols, full.classSymbols);
});
