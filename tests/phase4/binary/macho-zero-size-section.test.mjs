import test from 'node:test';
import assert from 'node:assert/strict';
import { parseMachO } from '../../../js/binary/macho-core.js';

test('Mach-O 64-bit segment with a zero-size non-zerofill section (offset=0) does not drop following sections', () => {
  // Minimal 64-bit Mach-O with 1 LC_SEGMENT_64 containing 2 sections:
  //   sec0: __empty (size=0, offset=0, S_REGULAR) — offset < seg.fileOffset
  //   sec1: __text  (size=16, offset=0x1000, S_REGULAR)
  const totalSize = 0x1020;
  const buf = new Uint8Array(totalSize);
  const dv = new DataView(buf.buffer);
  const writeStr = (off, s) => { for (let i = 0; i < s.length; i++) buf[off + i] = s.charCodeAt(i); };

  // mach_header_64 (32 bytes)
  dv.setUint32(0, 0xfeedfacf, true);  // MH_MAGIC_64
  dv.setUint32(4, 0x0100000c, true);  // CPU_TYPE_ARM64
  dv.setUint32(8, 0, true);           // subtype
  dv.setUint32(12, 2, true);          // MH_EXECUTE
  dv.setUint32(16, 1, true);          // ncmds = 1
  const cmdSize = 72 + 2 * 80;
  dv.setUint32(20, cmdSize, true);    // sizeofcmds
  dv.setUint32(24, 0, true);          // flags
  dv.setUint32(28, 0, true);          // reserved

  // LC_SEGMENT_64 at offset 32
  const lc = 32;
  dv.setUint32(lc + 0, 0x19, true);         // LC_SEGMENT_64
  dv.setUint32(lc + 4, cmdSize, true);
  writeStr(lc + 8, '__TEXT');
  dv.setBigUint64(lc + 24, 0x100000000n, true); // vmaddr
  dv.setBigUint64(lc + 32, 0x2000n, true);      // vmsize
  dv.setBigUint64(lc + 40, 0x1000n, true);      // fileoff = 0x1000
  dv.setBigUint64(lc + 48, 0x20n, true);        // filesize = 0x20
  dv.setUint32(lc + 56, 5, true);               // maxprot r-x
  dv.setUint32(lc + 60, 5, true);               // initprot r-x
  dv.setUint32(lc + 64, 2, true);               // nsects = 2
  dv.setUint32(lc + 68, 0, true);               // flags

  // section 0: zero-size section with file offset 0 (< seg.fileOffset)
  const s0 = lc + 72;
  writeStr(s0 + 0, '__empty');
  writeStr(s0 + 16, '__TEXT');
  dv.setBigUint64(s0 + 32, 0x100000000n, true); // addr
  dv.setBigUint64(s0 + 40, 0n, true);           // size = 0
  dv.setUint32(s0 + 48, 0, true);               // offset = 0
  dv.setUint32(s0 + 64, 0, true);               // S_REGULAR

  // section 1: valid __text section after the zero-size section
  const s1 = s0 + 80;
  writeStr(s1 + 0, '__text');
  writeStr(s1 + 16, '__TEXT');
  dv.setBigUint64(s1 + 32, 0x100000000n, true); // addr
  dv.setBigUint64(s1 + 40, 16n, true);          // size = 16
  dv.setUint32(s1 + 48, 0x1000, true);          // offset = 0x1000
  dv.setUint32(s1 + 64, 0x80000400, true);      // S_ATTR_PURE_INSTRUCTIONS | S_ATTR_SOME_INSTRUCTIONS

  const img = parseMachO(buf);
  const names = img.sections.map((s) => s.name);
  assert.ok(names.includes('__empty'), 'zero-size section should be parsed');
  assert.ok(names.includes('__text'), 'following __text section must not be dropped');
});
