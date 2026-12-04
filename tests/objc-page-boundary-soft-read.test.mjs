import test from 'node:test';
import assert from 'node:assert/strict';
import { buildObjcModel } from '../js/objc-legacy.js';

function writeU64(buf, off, val) {
  new DataView(buf.buffer, buf.byteOffset, buf.byteLength).setBigUint64(off, BigInt(val), true);
}
function writeU32(buf, off, val) {
  new DataView(buf.buffer, buf.byteOffset, buf.byteLength).setUint32(off, val >>> 0, true);
}
function writeCStr(buf, off, text) {
  const bytes = new TextEncoder().encode(text);
  buf.set(bytes, off);
  buf[off + bytes.length] = 0;
}

test('buildObjcModel reads class_ro_t and cstring cleanly across 64KB page boundaries and still honors true EOF soft reads', async () => {
  // Layout inside a synthetic 256KB VM space starting at 0x100000000
  const BASE = 0x100000000n;
  const mem = new Uint8Array(0x40000);
  const putU64 = (va, val) => writeU64(mem, Number(va - BASE), val);
  const putU32 = (va, val) => writeU32(mem, Number(va - BASE), val);
  const putStr = (va, text) => writeCStr(mem, Number(va - BASE), text);

  // Class 0: normal class on page 0 (populates 64KB cache for 0x100010000 and 0x100020000)
  const cls0 = BASE + 0x1000n;
  const ro0 = BASE + 0x10100n;      // inside page 0x100010000
  const name0 = BASE + 0x20100n;    // inside page 0x100020000
  putU64(cls0 + 32n, ro0);
  putU32(ro0 + 8n, 16);
  putU64(ro0 + 24n, name0);
  putStr(name0, 'NormalClass');

  // Class 1: class_ro_t starts 16 bytes before 64KB page boundary (0x10001fff0 -> crosses into 0x100020000)
  const cls1 = BASE + 0x1040n;
  const ro1 = BASE + 0x1fff0n;
  const name1 = BASE + 0x20200n;
  putU64(cls1 + 32n, ro1);
  putU32(ro1 + 8n, 32);
  putU64(ro1 + 24n, name1);
  putStr(name1, 'CrossPageRoClass');

  // Class 2: cstring name starts 8 bytes before 64KB page boundary (0x10002fff8 -> crosses into 0x100030000)
  const cls2 = BASE + 0x1080n;
  const ro2 = BASE + 0x10200n;
  const name2 = BASE + 0x2fff8n;
  putU64(cls2 + 32n, ro2);
  putU32(ro2 + 8n, 24);
  putU64(ro2 + 24n, name2);
  putStr(name2, 'CrossPageNameClass');

  // Class 3: cstring near true EOF of memory buffer (only 14 bytes left before end of mem -> must succeed via soft read)
  const cls3 = BASE + 0x10c0n;
  const ro3 = BASE + 0x10300n;
  const name3 = BASE + BigInt(mem.length - 14);
  putU64(cls3 + 32n, ro3);
  putU32(ro3 + 8n, 16);
  putU64(ro3 + 24n, name3);
  putStr(name3, 'NearEofClass'); // 12 chars + NUL = 13 <= 14

  // __objc_classlist at BASE + 0x2000n (4 pointers)
  const listAddr = BASE + 0x2000n;
  putU64(listAddr + 0n, cls0);
  putU64(listAddr + 8n, cls1);
  putU64(listAddr + 16n, cls2);
  putU64(listAddr + 24n, cls3);

  const read = async (addr, len) => {
    const start = Number(addr - BASE);
    if (start < 0 || start >= mem.length) return null;
    const end = Math.min(mem.length, start + len);
    return mem.subarray(start, end);
  };

  const model = await buildObjcModel(read, { vmAddr: listAddr, size: 32n }, null, BASE);
  const names = model.classes.map((c) => c.name).sort();
  assert.deepEqual(names, ['CrossPageNameClass', 'CrossPageRoClass', 'NearEofClass', 'NormalClass']);
  assert.equal(model.completeness.classes.invalidEntries, 0);
  assert.equal(model.completeness.complete, true);
});

test('pagedReader get() continues via direct() when a page read returns a short non-EOF chunk', async () => {
  const BASE = 0x100000000n;
  const mem = new Uint8Array(0x20000);
  const putU64 = (va, val) => writeU64(mem, Number(va - BASE), val);
  const putU32 = (va, val) => writeU32(mem, Number(va - BASE), val);
  const putStr = (va, text) => writeCStr(mem, Number(va - BASE), text);

  const cls0 = BASE + 0x1000n;
  const ro0 = BASE + 0x10100n;
  const name0 = BASE + 0x10200n; // inside page 0x100010000, but mock reader caps page reads at 0x208 bytes
  putU64(cls0 + 32n, ro0);
  putU32(ro0 + 8n, 16);
  putU64(ro0 + 24n, name0);
  putStr(name0, 'ShortPageChunkClass');

  const listAddr = BASE + 0x2000n;
  putU64(listAddr, cls0);

  // Mock reader: full page read at 0x100010000 returns only 0x208 bytes (truncating name0 mid-string),
  // while subsequent reads at exact cursor return remaining bytes (non-EOF).
  const read = async (addr, len) => {
    const start = Number(addr - BASE);
    if (start < 0 || start >= mem.length) return null;
    const cap = (addr === BASE + 0x10000n && len >= 0x10000) ? 0x208 : len;
    const end = Math.min(mem.length, start + Math.min(len, cap));
    return mem.subarray(start, end);
  };

  const model = await buildObjcModel(read, { vmAddr: listAddr, size: 8n }, null, BASE);
  assert.deepEqual(model.classes.map((c) => c.name), ['ShortPageChunkClass']);
  assert.equal(model.completeness.complete, true);
});

test('direct() fails closed on MAX_DIRECT_CHUNKS exhaustion instead of mistaking it for true EOF', async () => {
  const BASE = 0x100000000n;
  const mem = new Uint8Array(0x20000);
  // 150 class pointers = 1200 bytes > MAX_DIRECT_CHUNKS (1024) when reader yields 1 byte per chunk
  const listAddr = BASE + 0x10000n;
  const listSize = 1200n;

  const read = async (addr, len) => {
    const start = Number(addr - BASE);
    if (start < 0 || start >= mem.length) return null;
    return mem.subarray(start, start + 1);
  };

  const model = await buildObjcModel(read, { vmAddr: listAddr, size: listSize }, null, BASE);
  assert.equal(model.classes.length, 0);
  assert.equal(model.completeness.complete, false);
});

test('pagedReader soft read does not fetch next page when cached page already contains NUL terminator (O(pages))', async () => {
  const PAGE = 65536;
  const page0 = new Uint8Array(PAGE);
  const label = new TextEncoder().encode('ShortNearEnd');
  const off = PAGE - 32; // within 32 bytes of page end, well below len=256
  page0.set(label, off);
  page0[off + label.length] = 0;

  let reads = 0;
  const read = async (addr, len) => {
    reads++;
    if (addr >= 0n && addr < BigInt(PAGE)) {
      const o = Number(addr);
      return page0.subarray(o, Math.min(PAGE, o + len));
    }
    return new Uint8Array(len);
  };

  const { pagedReader } = await import('../js/objc-legacy.js');
  const get = pagedReader(read, PAGE, 8);
  // First read caches page 0
  const first = await get(0n, 4, false);
  assert.equal(first.length, 4);
  assert.equal(reads, 1);

  // Soft read near page end whose NUL terminator is already in cached page 0 must trigger 0 extra reads
  const s = await get(BigInt(off), 256, true);
  assert.ok(s && s.indexOf(0) === label.length);
  assert.equal(reads, 1, 'cached NUL-terminated soft read must not trigger additional page reads');
});
