import test from 'node:test';
import assert from 'node:assert/strict';

import { parseObjcExtendedMetadata } from '../js/apple/objc-metadata.js';
import { probeAppleLanguageMetadata } from '../js/apple/knowledge.js';
import { parseMachO } from '../js/binary/macho-core.js';
import { sanitizePointer } from '../js/objc-legacy.js';
import '../js/objc-stub-recovery.js';
import { parseGoTypeDescriptor } from '../js/metadata/go.js';

function writeU16(buf, off, val) {
  buf[off] = val & 0xff;
  buf[off + 1] = (val >>> 8) & 0xff;
}
function writeU32(buf, off, val) {
  buf[off] = val & 0xff;
  buf[off + 1] = (val >>> 8) & 0xff;
  buf[off + 2] = (val >>> 16) & 0xff;
  buf[off + 3] = (val >>> 24) & 0xff;
}
function writeU64(buf, off, val) {
  const big = BigInt(val);
  for (let i = 0; i < 8; i++) buf[off + i] = Number((big >> BigInt(i * 8)) & 0xffn);
}

// ---------------------------------------------------------------------------
// R2-T3-1: parseObjcExtendedMetadata forwards opts.pointerFormat to sanitizePointer
// ---------------------------------------------------------------------------
test('R2-T3-1: parseObjcExtendedMetadata decodes arm64e authenticated chained rebase pointers with pointerFormat', async () => {
  const base = 0x100000000n;
  const mem = new Map();
  const put = (addr, bytes) => mem.set(addr, bytes);
  const putU64 = (addr, val) => { const b = new Uint8Array(8); writeU64(b, 0, val); put(addr, b); };
  const putStr = (addr, text) => put(addr, new TextEncoder().encode(text + '\0'));

  // arm64e authenticated rebase (format 1): bit 63 = 1 (auth), bit 62 = 0 (rebase), low 32 = runtime offset
  const authRebase = (off) => (1n << 63n) | BigInt(off);

  const protoList = base + 0x1000n;
  const protoAddr = base + 0x2000n;
  const protoName = base + 0x3000n;
  putU64(protoList, authRebase(0x2000));

  const protoBuf = new Uint8Array(72);
  writeU64(protoBuf, 8, authRebase(0x3000)); // protocol_t.name
  writeU32(protoBuf, 64, 72);               // protocol_t.size
  writeU32(protoBuf, 68, 0);                // protocol_t.flags
  put(protoAddr, protoBuf);
  putStr(protoName, 'Arm64eChainedProto');

  const read = async (addr, len) => {
    for (const [k, v] of mem.entries()) {
      if (addr >= k && addr < k + BigInt(v.length)) {
        const off = Number(addr - k);
        return v.subarray(off, Math.min(v.length, off + len));
      }
    }
    return null;
  };

  // Directly call parseObjcExtendedMetadata with pointerFormat=1 and NO custom resolvePointer
  const res = await parseObjcExtendedMetadata(
    read,
    { protocolList: { vmAddr: protoList, size: 8n } },
    { imageBase: base, pointerFormat: 1, architecture: 'arm64e' },
  );
  assert.equal(res.protocols.length, 1);
  assert.equal(res.protocols[0].name, 'Arm64eChainedProto');
  assert.equal(res.completeness.protocols.complete, true);
});

// ---------------------------------------------------------------------------
// R2-T3-2: probeAppleLanguageMetadata(image, 'objc') propagates chained pointerFormat/resolvePointer
// ---------------------------------------------------------------------------
test('R2-T3-2: probeAppleLanguageMetadata(image, objc) decodes arm64e chained rebase class/protocol pointers', async () => {
  // Build a minimal 64-bit arm64e Mach-O with:
  // - __TEXT segment (vmaddr 0x100000000, fileoff 0, size 0x1000) containing __objc_classname
  // - __DATA segment (vmaddr 0x100001000, fileoff 0x1000, size 0x1000) containing __objc_classlist + class_t + class_ro_t
  // - __LINKEDIT segment (vmaddr 0x100002000, fileoff 0x2000, size 0x1000) containing LC_DYLD_CHAINED_FIXUPS (format 1 = arm64e)
  const buf = new Uint8Array(0x3000);
  const enc = new TextEncoder();
  const putAscii = (off, s) => buf.set(enc.encode(s), off);
  const authRebase = (off) => (1n << 63n) | BigInt(off);

  // Mach-O 64-bit header (32 bytes)
  writeU32(buf, 0, 0xfeedfacf);  // MH_MAGIC_64
  writeU32(buf, 4, 0x0100000c);  // CPU_TYPE_ARM64
  writeU32(buf, 8, 2);           // CPU_SUBTYPE_ARM64E
  writeU32(buf, 12, 2);          // MH_EXECUTE
  writeU32(buf, 16, 4);          // ncmds: 3 segments + LC_DYLD_CHAINED_FIXUPS
  const segTextSize = 72 + 80;   // 1 section (__objc_classname)
  const segDataSize = 72 + 80;   // 1 section (__objc_classlist)
  const segLinkSize = 72;        // 0 sections
  const cfCmdSize = 16;
  writeU32(buf, 20, segTextSize + segDataSize + segLinkSize + cfCmdSize);
  writeU32(buf, 24, 0);

  let p = 32;
  // LC_SEGMENT_64 __TEXT
  writeU32(buf, p, 0x19); writeU32(buf, p + 4, segTextSize);
  putAscii(p + 8, '__TEXT');
  writeU64(buf, p + 24, 0x100000000n); // vmaddr
  writeU64(buf, p + 32, 0x1000n);      // vmsize
  writeU64(buf, p + 40, 0n);           // fileoff
  writeU64(buf, p + 48, 0x1000n);      // filesize
  writeU32(buf, p + 56, 5); writeU32(buf, p + 60, 5);
  writeU32(buf, p + 64, 1);            // nsects
  let s = p + 72;
  putAscii(s, '__objc_classname'); putAscii(s + 16, '__TEXT');
  writeU64(buf, s + 32, 0x100000800n); // addr
  writeU64(buf, s + 40, 0x40n);        // size
  writeU32(buf, s + 48, 0x800);        // offset
  p += segTextSize;

  // LC_SEGMENT_64 __DATA
  writeU32(buf, p, 0x19); writeU32(buf, p + 4, segDataSize);
  putAscii(p + 8, '__DATA');
  writeU64(buf, p + 24, 0x100001000n); // vmaddr
  writeU64(buf, p + 32, 0x1000n);      // vmsize
  writeU64(buf, p + 40, 0x1000n);      // fileoff
  writeU64(buf, p + 48, 0x1000n);      // filesize
  writeU32(buf, p + 56, 3); writeU32(buf, p + 60, 3);
  writeU32(buf, p + 64, 1);            // nsects
  s = p + 72;
  putAscii(s, '__objc_classlist'); putAscii(s + 16, '__DATA');
  writeU64(buf, s + 32, 0x100001000n); // addr
  writeU64(buf, s + 40, 8n);           // size (1 class ptr)
  writeU32(buf, s + 48, 0x1000);       // offset
  p += segDataSize;

  // LC_SEGMENT_64 __LINKEDIT
  writeU32(buf, p, 0x19); writeU32(buf, p + 4, segLinkSize);
  putAscii(p + 8, '__LINKEDIT');
  writeU64(buf, p + 24, 0x100002000n);
  writeU64(buf, p + 32, 0x1000n);
  writeU64(buf, p + 40, 0x2000n);
  writeU64(buf, p + 48, 0x1000n);
  writeU32(buf, p + 56, 1); writeU32(buf, p + 60, 1);
  writeU32(buf, p + 64, 0);
  p += segLinkSize;

  // LC_DYLD_CHAINED_FIXUPS at fileoff 0x2000, size 0x80
  writeU32(buf, p, 0x80000034); writeU32(buf, p + 4, 16);
  writeU32(buf, p + 8, 0x2000); writeU32(buf, p + 12, 0x80);

  // Class name at 0x800 (VM 0x100000800)
  putAscii(0x800, 'Arm64eKnowledgeClass\0');
  // __objc_classlist[0] at 0x1000 -> authRebase(0x1100) (VM 0x100001100)
  writeU64(buf, 0x1000, authRebase(0x1100));
  // class_t at 0x1100: data at +32 -> authRebase(0x1200) (VM 0x100001200)
  writeU64(buf, 0x1100 + 32, authRebase(0x1200));
  // class_ro_t at 0x1200: instanceSize=8 at +8, name at +24 -> authRebase(0x800)
  writeU32(buf, 0x1200 + 8, 8);
  writeU64(buf, 0x1200 + 24, authRebase(0x800));

  // Minimal dyld_chained_fixups_header at 0x2000:
  // fixups_version=0, starts_offset=32, imports_offset=96, symbols_offset=96, imports_count=0, imports_format=1, symbols_format=0
  const cf = 0x2000;
  writeU32(buf, cf + 0, 0);
  writeU32(buf, cf + 4, 32);
  writeU32(buf, cf + 8, 96);
  writeU32(buf, cf + 12, 96);
  writeU32(buf, cf + 16, 0);
  writeU32(buf, cf + 20, 1);
  writeU32(buf, cf + 24, 0);
  // dyld_chained_starts_in_image at cf + 32: seg_count = 3, seg_info_offset = [0, 16, 0]
  const si = cf + 32;
  writeU32(buf, si + 0, 3);
  writeU32(buf, si + 4, 0);  // __TEXT
  writeU32(buf, si + 8, 16); // __DATA -> si + 16
  writeU32(buf, si + 12, 0); // __LINKEDIT
  // dyld_chained_starts_in_segment at si + 16:
  // size=24, page_size=0x1000, pointer_format=1 (DYLD_CHAINED_PTR_ARM64E), segment_offset=0x1000, max_valid_pointer=0, page_count=1, page_start[0]=0
  const ss = si + 16;
  writeU32(buf, ss + 0, 24);
  writeU16(buf, ss + 4, 0x1000);
  writeU16(buf, ss + 6, 1); // DYLD_CHAINED_PTR_ARM64E
  writeU64(buf, ss + 8, 0x1000n);
  writeU32(buf, ss + 16, 0);
  writeU16(buf, ss + 20, 1);
  writeU16(buf, ss + 22, 0); // chain starts at offset 0 of page 0 (0x1000)

  const image = parseMachO(buf);
  const res = await probeAppleLanguageMetadata(image, 'objc');
  assert.equal(res.counts.types, 1, 'expected arm64e chained class to be recovered via probeAppleLanguageMetadata');
  assert.equal(res.completeness.complete, true);
});

// ---------------------------------------------------------------------------
// R2-T3-3: sanitizePointer rejects zero-offset arm64e authenticated rebase
// ---------------------------------------------------------------------------
test('R2-T3-3: sanitizePointer returns null for zero-offset arm64e authenticated rebase pointer', () => {
  const base = 0x100000000n;
  // auth=1 (bit 63), bind=0 (bit 62), diversity=0x1234 (bits 32..47), target offset=0 (bits 0..31)
  const zeroOffsetAuth = (1n << 63n) | (0x1234n << 32n);
  for (const fmt of [1, 7, 9, 10, 12]) {
    assert.equal(sanitizePointer(zeroOffsetAuth, base, fmt), null, `format ${fmt} zero-offset auth rebase must return null`);
    assert.equal(sanitizePointer(zeroOffsetAuth | 0x4000n, base, fmt), base + 0x4000n);
  }
});

// ---------------------------------------------------------------------------
// R2-T3-4: objc-stub-recovery textAt short-read guard & arm64e pointerFormat propagation
// ---------------------------------------------------------------------------
test('R2-T3-4: objc-stub-recovery avoids budget spin on short-read textAt and decodes arm64e selref', async () => {
  const recover = globalThis.HexObjCStubRecovery?.recover;
  assert.equal(typeof recover, 'function');

  // 1. Short-read in textAt must fail immediately instead of spinning operation budget
  let opCalls = 0;
  const makeBudget = () => ({
    expired: () => false,
    takeRegion: () => true,
    takeRead: () => true,
    takeResident: () => true,
    releaseResident: () => {},
    takeOperation: () => { opCalls++; return opCalls < 1000; },
    takeString: () => true,
    takeName: () => true,
  });

  // Minimal Words stub that triggers ADRP -> LDR x1 (selref) -> BR on 3 words
  const Words = {
    KIND: { BRANCH: 1, RET: 2, OTHER: 0 },
    pcRelTarget(w, pc) {
      if (w === 1) return { reg: 16, value: 0x100002000n };
      return null;
    },
    pairedOffset(w) {
      if (w === 2) return { load: true, rn: 16, rd: 1, imm: 0n };
      return null;
    },
    classifyWord(w) { return w === 3 ? 1 : 0; },
  };

  const stubCode = new Uint8Array(12);
  writeU32(stubCode, 0, 1);
  writeU32(stubCode, 4, 2);
  writeU32(stubCode, 8, 3);

  const authRebaseSel = new Uint8Array(8);
  // arm64e authenticated rebase pointing to offset 0x3020 (inside __objc_methname [0x3000, 0x3100))
  writeU64(authRebaseSel, 0, (1n << 63n) | 0x3020n);

  const base = 0x100000000n;
  const slice = {
    offset: 0n,
    size: 0x4000n,
    info: { textVM: base, pointerFormat: 1 },
    regions: [
      { section: '__objc_stubs', vmAddr: base + 0x1000n, fileOffset: 0x1000n, size: 12n },
      { section: '__objc_selrefs', vmAddr: base + 0x2000n, fileOffset: 0x2000n, size: 8n },
      { section: '__objc_methname', vmAddr: base + 0x3000n, fileOffset: 0x3000n, size: 0x100n, cstrings: true },
    ],
  };

  // Case A: short read of __objc_methname (only 8 bytes returned while offset is 0x20 -> p.offset >= p.bytes.length)
  opCalls = 0;
  const resShort = await recover({
    slice,
    known: [],
    fileSize: 0x4000n,
    Words,
    budget: makeBudget(),
    sanitizePointer,
    readRange: async (off) => {
      if (off === 0x1000n) return stubCode;
      if (off === 0x2000n) return authRebaseSel;
      if (off === 0x3000n) return new Uint8Array(8); // short read!
      return new Uint8Array(0);
    },
  });
  assert.equal(resShort.length, 0);
  assert.ok(opCalls < 20, `textAt must not spin operation budget on short read (got ${opCalls} ops)`);

  // Case B: full read of __objc_methname recovers arm64e authenticated selref selector
  const methname = new Uint8Array(0x100);
  methname.set(new TextEncoder().encode('doArm64eThing:\0'), 0x20);
  const resOk = await recover({
    slice,
    known: [],
    fileSize: 0x4000n,
    Words,
    budget: makeBudget(),
    sanitizePointer,
    readRange: async (off) => {
      if (off === 0x1000n) return stubCode;
      if (off === 0x2000n) return authRebaseSel;
      if (off === 0x3000n) return methname;
      return new Uint8Array(0);
    },
  });
  assert.equal(resOk.length, 1);
  assert.equal(resOk[0].name, '_objc_msgSend$doArm64eThing:');
});

// ---------------------------------------------------------------------------
// R2-T3-5: parseGoTypeDescriptor rejects negative nameOff
// ---------------------------------------------------------------------------
test('R2-T3-5: parseGoTypeDescriptor ignores negative nameOff instead of reading before typesBase', () => {
  const buf = new Uint8Array(128);
  // Put a bogus Go 1.17+ reflect.name at offset 4 (BEFORE typesBase = 32): flags=0, len=4, "LEAK"
  buf[4] = 0;
  buf[5] = 4;
  buf.set(new TextEncoder().encode('LEAK'), 6);

  // Place a 64-bit Go _type (48 bytes) at typeOff = 32 (typesBase = 32)
  const typeOff = 32;
  writeU64(buf, typeOff + 0, 8n); // size = 8
  writeU64(buf, typeOff + 8, 0n); // ptrdata = 0
  buf[typeOff + 23] = 2;          // kind = int (2)
  // Set str nameOff (at typeOff + 40) to -28 (0xffffffe4), which would point to typesBase - 28 = 4 ("LEAK")!
  writeU32(buf, typeOff + 40, (-28) >>> 0);

  const parsed = parseGoTypeDescriptor(buf, typeOff, {
    ptrSize: 8,
    little: true,
    version: '1.21',
    typesBase: 32,
  });
  assert.ok(parsed);
  assert.notEqual(parsed.name, 'LEAK', 'negative nameOff must not read bytes before typesBase');
  assert.match(parsed.name, /^go_type_int_/);
});
