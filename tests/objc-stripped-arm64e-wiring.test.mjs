import { describe, it } from 'node:test';
import assert from 'node:assert/strict';

import { parseMachO } from '../js/binary/macho.js';
import { MemoryByteSource, ByteSource } from '../js/binary/source.js';
import { analysisFromBinaryImage } from '../js/platform/analysis-result.js';
import { resolveStrippedObjcMethods } from '../js/analysis/apple/objc-method-resolver.js';
import { SymbolIndex } from '../js/symbols.js';

const MH_MAGIC_64 = 0xfeedfacf;
const CPU_TYPE_ARM64 = 0x0100000c;
const CPU_SUBTYPE_ARM64_ALL = 0;
const CPU_SUBTYPE_ARM64E = 2;
const MH_EXECUTE = 2;
const LC_SEGMENT_64 = 0x19;
const LC_SYMTAB = 0x02;
const LC_DYLD_CHAINED_FIXUPS = 0x80000034;

function writeFixedStr(buf, off, str, len) {
  for (let i = 0; i < len; i++) buf[off + i] = i < str.length ? str.charCodeAt(i) : 0;
}

function writeCString(buf, off, str) {
  for (let i = 0; i < str.length; i++) buf[off + i] = str.charCodeAt(i);
  buf[off + str.length] = 0;
  return str.length + 1;
}

function encodePointer(va, imageBase, mode, { auth = false, next = 0, diversity = 0x1234, key = 0, addrDiv = true } = {}) {
  const offset = va - imageBase;
  if (mode === 'arm64-format6') {
    // DYLD_CHAINED_PTR_64_OFFSET: bind=0 (bit 63), next (bits 51..62), high8=0 (36..43), target=offset (0..35)
    return (BigInt(next & 0xfff) << 51n) | (offset & 0xfffffffffn);
  }
  if (mode === 'arm64e-format12' || mode === 'arm64e-format1') {
    if (auth) {
      // arm64e auth rebase: bit63=1, bit62=0, next (51..61), key (49..50), addrDiv (48), diversity (32..47), target=offset (0..31)
      return (1n << 63n)
        | (BigInt(next & 0x7ff) << 51n)
        | (BigInt(key & 0x3) << 49n)
        | ((addrDiv ? 1n : 0n) << 48n)
        | (BigInt(diversity & 0xffff) << 32n)
        | (offset & 0xffffffffn);
    }
    const targetVal = mode === 'arm64e-format1' ? (va & 0x7ffffffffffn) : (offset & 0x7ffffffffffn);
    return (BigInt(next & 0x7ff) << 51n) | targetVal;
  }
  return va;
}

/**
 * Build a valid, parseable 64-bit Mach-O binary containing realistic ObjC metadata
 * (__objc_classlist, __objc_catlist, __objc_selrefs, __objc_classrefs, __objc_methname,
 * __objc_classname, __objc_data, __objc_ivar) plus optional LC_DYLD_CHAINED_FIXUPS and LC_SYMTAB.
 */
function buildSyntheticObjcMachO({
  mode = 'arm64-format6', // 'arm64-format6' | 'arm64e-format12' | 'arm64e-format1'
  includeChainedFixups = true,
  symtabOverrides = [], // Array<{ name: string, address: bigint }>
  classCount = 8,
} = {}) {
  const imageBase = 0x100000000n;
  const isArm64e = mode !== 'arm64-format6';
  const pointerFormat = mode === 'arm64-format6' ? 6 : (mode === 'arm64e-format1' ? 1 : 12);

  // Page layout (16KB pages = 0x4000)
  // 0x0000..0x4000: __TEXT (header + load cmds + __text + __objc_methname + __objc_classname)
  // 0x4000..0x8000: __DATA_CONST (__objc_classlist, __objc_catlist, __objc_selrefs, __objc_classrefs, __const)
  // 0x8000..0xC000: __DATA (__objc_data, __objc_ivar)
  // 0xC000..0x10000: __LINKEDIT (chained fixups + optional symtab)
  const totalSize = 0x10000;
  const buf = new Uint8Array(totalSize);
  const dv = new DataView(buf.buffer);

  const textSegOff = 0x0000;
  const textSegSize = 0x4000;
  const textCodeOff = 0x1000;
  const textCodeSize = 0x1800;
  const methnameOff = 0x2800;
  const methnameSize = 0x1000;
  const classnameOff = 0x3800;
  const classnameSize = 0x0800;

  const dataConstOff = 0x4000;
  const dataConstSize = 0x4000;
  const classlistOff = 0x4000;
  const classlistSize = 0x0200;
  const catlistOff = 0x4200;
  const catlistSize = 0x0200;
  const selrefsOff = 0x4400;
  const selrefsSize = 0x0400;
  const classrefsOff = 0x4800;
  const classrefsSize = 0x0200;
  const constOff = 0x4a00;
  const constSize = 0x3600;

  const dataOff = 0x8000;
  const dataSize = 0x4000;
  const objcDataOff = 0x8000;
  const objcDataSize = 0x3800;
  const objcIvarOff = 0xb800;
  const objcIvarSize = 0x0800;

  const linkeditOff = 0xc000;
  const linkeditSize = 0x4000;

  // Fill __text with valid ARM64 `ret` instructions (0xd65f03c0)
  for (let off = textCodeOff; off < textCodeOff + textCodeSize; off += 4) {
    dv.setUint32(off, 0xd65f03c0, true);
  }

  let methCur = methnameOff;
  let clsNameCur = classnameOff;
  let selrefCur = selrefsOff;
  let constCur = constOff;
  let objcDataCur = objcDataOff;
  let ivarCur = objcIvarOff;
  let codeCur = textCodeOff + 0x40;

  const allocMethName = (str) => {
    const off = methCur;
    methCur += writeCString(buf, off, str);
    return imageBase + BigInt(off);
  };
  const allocClassName = (str) => {
    const off = clsNameCur;
    clsNameCur += writeCString(buf, off, str);
    return imageBase + BigInt(off);
  };
  const allocCode = () => {
    const va = imageBase + BigInt(codeCur);
    codeCur += 0x10;
    return va;
  };
  const allocSelref = (strVa) => {
    const off = selrefCur;
    selrefCur += 8;
    dv.setBigUint64(off, encodePointer(strVa, imageBase, mode, { auth: false }), true);
    return imageBase + BigInt(off);
  };

  // Place one selector string at an offset whose low 2 bytes are printable ASCII (0x3040 -> "@0\0")
  // to verify indirect selrefs are never misread as direct ASCII C-strings.
  const asciiTrapOff = 0x3040;
  writeCString(buf, asciiTrapOff, 'trapAsciiOffsetSelector:');
  const asciiTrapStrVa = imageBase + BigInt(asciiTrapOff);
  const asciiTrapSelrefVa = allocSelref(asciiTrapStrVa);

  const expectedMethods = new Map(); // imp -> "-[Class sel]" or "+[Class sel]"
  const expectedClasses = new Map(); // clsVa -> "_OBJC_CLASS_$_Class"
  const expectedIvars = new Map();   // ivarVa -> "_OBJC_IVAR_$_Class.ivar"

  // Superclass NSObject in __objc_data
  const nsObjNameVa = allocClassName('NSObject');
  const nsObjRoOff = constCur; constCur += 72;
  const nsObjRoVa = imageBase + BigInt(nsObjRoOff);
  dv.setBigUint64(nsObjRoOff + 24, encodePointer(nsObjNameVa, imageBase, mode, { auth: false }), true);
  const nsObjClsOff = objcDataCur; objcDataCur += 40;
  const nsObjClsVa = imageBase + BigInt(nsObjClsOff);
  dv.setBigUint64(nsObjClsOff + 32, encodePointer(nsObjRoVa, imageBase, mode, { auth: false }), true);

  let classListIdx = 0;
  let catListIdx = 0;
  let classRefIdx = 0;

  for (let c = 0; c < classCount; c++) {
    const className = `AppService${c}`;
    const classNameVa = allocClassName(className);

    // 1. Instance methods: relative small method list (indirect selrefs, 0x80000000 | 12)
    const instMlistOff = constCur;
    const instMlistVa = imageBase + BigInt(instMlistOff);
    const instCount = c === 0 ? 3 : 2;
    constCur += 8 + instCount * 12;
    constCur = (constCur + 7) & ~7;
    dv.setUint32(instMlistOff, 0x80000000 | 12, true);
    dv.setUint32(instMlistOff + 4, instCount, true);

    for (let m = 0; m < instCount; m++) {
      const selName = (c === 0 && m === 2) ? 'trapAsciiOffsetSelector:' : `handleEvent${c}_${m}:`;
      const selrefVa = (c === 0 && m === 2) ? asciiTrapSelrefVa : allocSelref(allocMethName(selName));
      const impVa = allocCode();
      const entryOff = instMlistOff + 8 + m * 12;
      const entryVa = instMlistVa + BigInt(8 + m * 12);
      dv.setInt32(entryOff + 0, Number(selrefVa - entryVa), true);
      dv.setInt32(entryOff + 4, 0, true);
      dv.setInt32(entryOff + 8, Number(impVa - (entryVa + 8n)), true);
      expectedMethods.set(impVa, `-[${className} ${selName}]`);
    }

    // 2. Class methods on metaclass: alternate between direct-selector relative list (0x80000000 | 0x40000000 | 12)
    // and 64-bit large method list (entsize = 24, auth PAC IMP pointers on arm64e)
    const metaMlistOff = constCur;
    const metaMlistVa = imageBase + BigInt(metaMlistOff);
    const clsSelName = `sharedService${c}`;
    const clsSelVa = allocMethName(clsSelName);
    const clsImpVa = allocCode();
    if (c % 2 === 0) {
      constCur += 8 + 12;
      constCur = (constCur + 7) & ~7;
      dv.setUint32(metaMlistOff, 0x80000000 | 0x40000000 | 12, true);
      dv.setUint32(metaMlistOff + 4, 1, true);
      const entryVa = metaMlistVa + 8n;
      dv.setInt32(metaMlistOff + 8, Number(clsSelVa - entryVa), true);
      dv.setInt32(metaMlistOff + 12, 0, true);
      dv.setInt32(metaMlistOff + 16, Number(clsImpVa - (entryVa + 8n)), true);
    } else {
      constCur += 8 + 24;
      constCur = (constCur + 7) & ~7;
      dv.setUint32(metaMlistOff, 24, true);
      dv.setUint32(metaMlistOff + 4, 1, true);
      dv.setBigUint64(metaMlistOff + 8, encodePointer(clsSelVa, imageBase, mode, { auth: false }), true);
      dv.setBigUint64(metaMlistOff + 16, 0n, true);
      dv.setBigUint64(metaMlistOff + 24, encodePointer(clsImpVa, imageBase, mode, { auth: isArm64e, diversity: 0x0000, key: 0 }), true);
    }
    expectedMethods.set(clsImpVa, `+[${className} ${clsSelName}]`);

    // 3. Ivar list (1 ivar per class)
    const ivarName = `_token${c}`;
    const ivarNameVa = allocMethName(ivarName);
    const ivarGlobalOff = ivarCur; ivarCur += 4;
    const ivarGlobalVa = imageBase + BigInt(ivarGlobalOff);
    dv.setInt32(ivarGlobalOff, 8 + c * 8, true);

    const ivarListOff = constCur; constCur += 8 + 32;
    const ivarListVa = imageBase + BigInt(ivarListOff);
    dv.setUint32(ivarListOff, 32, true);
    dv.setUint32(ivarListOff + 4, 1, true);
    dv.setBigUint64(ivarListOff + 8, encodePointer(ivarGlobalVa, imageBase, mode, { auth: false }), true);
    dv.setBigUint64(ivarListOff + 16, encodePointer(ivarNameVa, imageBase, mode, { auth: false }), true);
    expectedIvars.set(ivarGlobalVa, `_OBJC_IVAR_$_${className}.${ivarName}`);

    // 4. class_ro_t + metaclass_ro_t
    const roOff = constCur; constCur += 72;
    const roVa = imageBase + BigInt(roOff);
    dv.setBigUint64(roOff + 24, encodePointer(classNameVa, imageBase, mode, { auth: false }), true);
    dv.setBigUint64(roOff + 32, encodePointer(instMlistVa, imageBase, mode, { auth: isArm64e, diversity: 0xc310, key: 2 }), true);
    dv.setBigUint64(roOff + 48, encodePointer(ivarListVa, imageBase, mode, { auth: false }), true);

    const metaRoOff = constCur; constCur += 72;
    const metaRoVa = imageBase + BigInt(metaRoOff);
    dv.setBigUint64(metaRoOff + 24, encodePointer(classNameVa, imageBase, mode, { auth: false }), true);
    dv.setBigUint64(metaRoOff + 32, encodePointer(metaMlistVa, imageBase, mode, { auth: isArm64e, diversity: 0xc310, key: 2 }), true);

    // 5. metaclass class_t + class_t in __objc_data
    const metaClsOff = objcDataCur; objcDataCur += 40;
    const metaClsVa = imageBase + BigInt(metaClsOff);
    dv.setBigUint64(metaClsOff + 32, encodePointer(metaRoVa, imageBase, mode, { auth: false }), true);

    const clsOff = objcDataCur; objcDataCur += 40;
    const clsVa = imageBase + BigInt(clsOff);
    dv.setBigUint64(clsOff + 0, encodePointer(metaClsVa, imageBase, mode, { auth: isArm64e, diversity: 0x6ae1, key: 2 }), true);
    dv.setBigUint64(clsOff + 8, encodePointer(nsObjClsVa, imageBase, mode, { auth: isArm64e, diversity: 0xb5ab, key: 2 }), true);
    dv.setBigUint64(clsOff + 32, encodePointer(roVa, imageBase, mode, { auth: false }) | (c % 2 === 0 ? 2n : 0n), true);

    expectedClasses.set(clsVa, `_OBJC_CLASS_$_${className}`);

    // Add to __objc_classlist and __objc_classrefs
    dv.setBigUint64(classlistOff + classListIdx * 8, encodePointer(clsVa, imageBase, mode, { auth: false }), true);
    classListIdx++;
    dv.setBigUint64(classrefsOff + classRefIdx * 8, encodePointer(clsVa, imageBase, mode, { auth: false }), true);
    classRefIdx++;

    // 6. Add category for first 3 classes
    if (c < 3) {
      const catInstOff = constCur; constCur += 8 + 12; constCur = (constCur + 7) & ~7;
      const catInstVa = imageBase + BigInt(catInstOff);
      const catInstSel = `catHelper${c}:`;
      const catInstImp = allocCode();
      dv.setUint32(catInstOff, 0x80000000 | 12, true);
      dv.setUint32(catInstOff + 4, 1, true);
      const catEntryVa = catInstVa + 8n;
      dv.setInt32(catInstOff + 8, Number(allocSelref(allocMethName(catInstSel)) - catEntryVa), true);
      dv.setInt32(catInstOff + 16, Number(catInstImp - (catEntryVa + 8n)), true);
      expectedMethods.set(catInstImp, `-[${className} ${catInstSel}]`);

      const catClsOff = constCur; constCur += 8 + 12; constCur = (constCur + 7) & ~7;
      const catClsVa = imageBase + BigInt(catClsOff);
      const catClsSel = `catClassHelper${c}`;
      const catClsImp = allocCode();
      dv.setUint32(catClsOff, 0x80000000 | 0x40000000 | 12, true);
      dv.setUint32(catClsOff + 4, 1, true);
      const catClsEntryVa = catClsVa + 8n;
      dv.setInt32(catClsOff + 8, Number(allocMethName(catClsSel) - catClsEntryVa), true);
      dv.setInt32(catClsOff + 16, Number(catClsImp - (catClsEntryVa + 8n)), true);
      expectedMethods.set(catClsImp, `+[${className} ${catClsSel}]`);

      const catStructOff = constCur; constCur += 32;
      const catStructVa = imageBase + BigInt(catStructOff);
      dv.setBigUint64(catStructOff + 8, encodePointer(clsVa, imageBase, mode, { auth: false }), true);
      dv.setBigUint64(catStructOff + 16, encodePointer(catInstVa, imageBase, mode, { auth: isArm64e, diversity: 0xc310, key: 2 }), true);
      dv.setBigUint64(catStructOff + 24, encodePointer(catClsVa, imageBase, mode, { auth: isArm64e, diversity: 0xc310, key: 2 }), true);

      dv.setBigUint64(catlistOff + catListIdx * 8, encodePointer(catStructVa, imageBase, mode, { auth: false }), true);
      catListIdx++;
    }
  }

  // Build __LINKEDIT: optional LC_DYLD_CHAINED_FIXUPS payload + optional LC_SYMTAB
  let linkCur = linkeditOff;
  let fixupsOff = 0;
  let fixupsSize = 0;
  if (includeChainedFixups) {
    fixupsOff = linkCur;
    // dyld_chained_fixups_header (28 bytes)
    // starts_offset = 32, imports_offset = 128, symbols_offset = 128, imports_count = 0, imports_format = 1, symbols_format = 0
    const startsOffset = 32;
    const importsOffset = 128;
    const symbolsOffset = 128;
    dv.setUint32(fixupsOff + 0, 0, true); // fixups_version
    dv.setUint32(fixupsOff + 4, startsOffset, true);
    dv.setUint32(fixupsOff + 8, importsOffset, true);
    dv.setUint32(fixupsOff + 12, symbolsOffset, true);
    dv.setUint32(fixupsOff + 16, 0, true); // imports_count
    dv.setUint32(fixupsOff + 20, 1, true); // DYLD_CHAINED_IMPORT
    dv.setUint32(fixupsOff + 24, 0, true); // symbols_format

    // dyld_chained_starts_in_image at fixupsOff + 32: 5 segments (__PAGEZERO, __TEXT, __DATA_CONST, __DATA, __LINKEDIT)
    const startsBase = fixupsOff + startsOffset;
    dv.setUint32(startsBase + 0, 5, true); // seg_count
    const dataConstSegStartsRel = 24;
    const dataSegStartsRel = 56;
    dv.setUint32(startsBase + 4 + 0 * 4, 0, true); // __PAGEZERO
    dv.setUint32(startsBase + 4 + 1 * 4, 0, true); // __TEXT
    dv.setUint32(startsBase + 4 + 2 * 4, dataConstSegStartsRel, true); // __DATA_CONST
    dv.setUint32(startsBase + 4 + 3 * 4, dataSegStartsRel, true); // __DATA
    dv.setUint32(startsBase + 4 + 4 * 4, 0, true); // __LINKEDIT

    // dyld_chained_starts_in_segment for __DATA_CONST (1 page, page_start = 0xffff NONE so chain walker succeeds cleanly)
    const p1 = startsBase + dataConstSegStartsRel;
    dv.setUint32(p1 + 0, 24, true); // size
    dv.setUint16(p1 + 4, 0x4000, true); // page_size
    dv.setUint16(p1 + 6, pointerFormat, true);
    dv.setBigUint64(p1 + 8, BigInt(dataConstOff), true); // segment_offset
    dv.setUint32(p1 + 16, 0, true); // max_valid_pointer
    dv.setUint16(p1 + 20, 1, true); // page_count
    dv.setUint16(p1 + 22, 0xffff, true); // DYLD_CHAINED_PTR_START_NONE

    // dyld_chained_starts_in_segment for __DATA
    const p2 = startsBase + dataSegStartsRel;
    dv.setUint32(p2 + 0, 24, true);
    dv.setUint16(p2 + 4, 0x4000, true);
    dv.setUint16(p2 + 6, pointerFormat, true);
    dv.setBigUint64(p2 + 8, BigInt(dataOff), true);
    dv.setUint32(p2 + 16, 0, true);
    dv.setUint16(p2 + 20, 1, true);
    dv.setUint16(p2 + 22, 0xffff, true);

    fixupsSize = 144;
    linkCur += fixupsSize;
  }

  let symoff = 0;
  let nsyms = 0;
  let stroff = 0;
  let strsize = 0;
  if (symtabOverrides.length > 0) {
    symoff = linkCur;
    nsyms = symtabOverrides.length;
    linkCur += nsyms * 16;
    stroff = linkCur;
    buf[linkCur++] = 0; // empty string at index 0
    for (let i = 0; i < symtabOverrides.length; i++) {
      const { name, address } = symtabOverrides[i];
      const strIdx = linkCur - stroff;
      linkCur += writeCString(buf, linkCur, name);
      const nlistOff = symoff + i * 16;
      dv.setUint32(nlistOff + 0, strIdx, true);
      buf[nlistOff + 4] = 0x0f; // N_SECT | N_EXT
      buf[nlistOff + 5] = 1;    // section 1 (__text)
      dv.setUint16(nlistOff + 6, 0, true);
      dv.setBigUint64(nlistOff + 8, address, true);
    }
    strsize = linkCur - stroff;
  }

  // Write Mach-O header and load commands
  let cmdOff = 32;
  let ncmds = 0;

  const writeSegment = (name, vmaddr, vmsize, fileoff, filesize, initprot, sections) => {
    const cmdsize = 72 + sections.length * 80;
    dv.setUint32(cmdOff + 0, LC_SEGMENT_64, true);
    dv.setUint32(cmdOff + 4, cmdsize, true);
    writeFixedStr(buf, cmdOff + 8, name, 16);
    dv.setBigUint64(cmdOff + 24, vmaddr, true);
    dv.setBigUint64(cmdOff + 32, BigInt(vmsize), true);
    dv.setBigUint64(cmdOff + 40, BigInt(fileoff), true);
    dv.setBigUint64(cmdOff + 48, BigInt(filesize), true);
    dv.setUint32(cmdOff + 56, initprot, true);
    dv.setUint32(cmdOff + 60, initprot, true);
    dv.setUint32(cmdOff + 64, sections.length, true);
    dv.setUint32(cmdOff + 68, 0, true);
    let secOff = cmdOff + 72;
    for (const s of sections) {
      writeFixedStr(buf, secOff + 0, s.name, 16);
      writeFixedStr(buf, secOff + 16, name, 16);
      dv.setBigUint64(secOff + 32, imageBase + BigInt(s.off), true);
      dv.setBigUint64(secOff + 40, BigInt(s.size), true);
      dv.setUint32(secOff + 48, s.off, true);
      dv.setUint32(secOff + 52, 3, true); // align
      dv.setUint32(secOff + 56, 0, true);
      dv.setUint32(secOff + 60, 0, true);
      dv.setUint32(secOff + 64, s.flags ?? 0, true);
      secOff += 80;
    }
    cmdOff += cmdsize;
    ncmds++;
  };

  writeSegment('__PAGEZERO', 0n, 0x100000000, 0, 0, 0, []);
  writeSegment('__TEXT', imageBase, textSegSize, textSegOff, textSegSize, 5, [
    { name: '__text', off: textCodeOff, size: textCodeSize, flags: 0x80000400 },
    { name: '__objc_methname', off: methnameOff, size: methnameSize, flags: 2 },
    { name: '__objc_classname', off: classnameOff, size: classnameSize, flags: 2 },
  ]);
  writeSegment('__DATA_CONST', imageBase + BigInt(dataConstOff), dataConstSize, dataConstOff, dataConstSize, 3, [
    { name: '__objc_classlist', off: classlistOff, size: classListIdx * 8, flags: 0 },
    { name: '__objc_catlist', off: catlistOff, size: catListIdx * 8, flags: 0 },
    { name: '__objc_selrefs', off: selrefsOff, size: selrefsSize, flags: 0 },
    { name: '__objc_classrefs', off: classrefsOff, size: classRefIdx * 8, flags: 0 },
    { name: '__const', off: constOff, size: constSize, flags: 0 },
  ]);
  writeSegment('__DATA', imageBase + BigInt(dataOff), dataSize, dataOff, dataSize, 3, [
    { name: '__objc_data', off: objcDataOff, size: objcDataSize, flags: 0 },
    { name: '__objc_ivar', off: objcIvarOff, size: objcIvarSize, flags: 0 },
  ]);
  writeSegment('__LINKEDIT', imageBase + BigInt(linkeditOff), linkeditSize, linkeditOff, linkeditSize, 1, []);

  if (includeChainedFixups) {
    dv.setUint32(cmdOff + 0, LC_DYLD_CHAINED_FIXUPS, true);
    dv.setUint32(cmdOff + 4, 16, true);
    dv.setUint32(cmdOff + 8, fixupsOff, true);
    dv.setUint32(cmdOff + 12, fixupsSize, true);
    cmdOff += 16;
    ncmds++;
  }

  if (symtabOverrides.length > 0) {
    dv.setUint32(cmdOff + 0, LC_SYMTAB, true);
    dv.setUint32(cmdOff + 4, 24, true);
    dv.setUint32(cmdOff + 8, symoff, true);
    dv.setUint32(cmdOff + 12, nsyms, true);
    dv.setUint32(cmdOff + 16, stroff, true);
    dv.setUint32(cmdOff + 20, strsize, true);
    cmdOff += 24;
    ncmds++;
  }

  const sizeofcmds = cmdOff - 32;
  dv.setUint32(0, MH_MAGIC_64, true);
  dv.setInt32(4, CPU_TYPE_ARM64, true);
  dv.setInt32(8, isArm64e ? CPU_SUBTYPE_ARM64E : CPU_SUBTYPE_ARM64_ALL, true);
  dv.setUint32(12, MH_EXECUTE, true);
  dv.setUint32(16, ncmds, true);
  dv.setUint32(20, sizeofcmds, true);
  dv.setUint32(24, 0, true);
  dv.setUint32(28, 0, true);

  return { buf, expectedMethods, expectedClasses, expectedIvars };
}

describe('stripped iOS ObjC arm64 & arm64e end-to-end wiring', () => {
  it('exposes chainedFixups.pointerFormat and recovers >= 99% of stripped arm64 ObjC methods through SymbolIndex', () => {
    const { buf, expectedMethods, expectedClasses, expectedIvars } = buildSyntheticObjcMachO({
      mode: 'arm64-format6',
      includeChainedFixups: true,
      classCount: 10,
    });

    const image = parseMachO(buf);
    assert.equal(image.metadata.chainedFixups?.pointerFormat, 6);
    assert.equal(image.metadata.chainedFixups?.pointerFormatsBySegment?.__DATA_CONST, 6);
    assert.equal(image.metadata.chainedFixups?.pointerFormatsBySegment?.__DATA, 6);

    const analysis = analysisFromBinaryImage(image);
    const symIdx = new SymbolIndex(analysis);

    let matched = 0;
    for (const [imp, expectedName] of expectedMethods) {
      const actual = symIdx.nameAt(imp);
      if (actual === expectedName) matched++;
    }
    const rate = matched / expectedMethods.size;
    assert.ok(expectedMethods.size >= 30, `expected >= 30 methods, got ${expectedMethods.size}`);
    assert.ok(rate >= 0.99, `arm64 ObjC method recovery rate ${(rate * 100).toFixed(1)}% < 99% (${matched}/${expectedMethods.size})`);

    // Verify local class and ivar symbols are also recovered
    for (const [va, expectedName] of expectedClasses) {
      assert.equal(symIdx.nameAt(va), expectedName);
    }
    for (const [va, expectedName] of expectedIvars) {
      assert.equal(symIdx.nameAt(va), expectedName);
    }
  });

  it('recovers >= 99% of stripped arm64e (format 12 & format 1) ObjC methods with authenticated PAC pointers', () => {
    for (const [mode, expectedFmt] of [['arm64e-format12', 12], ['arm64e-format1', 1]]) {
      const { buf, expectedMethods } = buildSyntheticObjcMachO({
        mode,
        includeChainedFixups: true,
        classCount: 10,
      });

      const image = parseMachO(buf);
      assert.equal(image.arch, 'arm64e');
      assert.equal(image.metadata.chainedFixups?.pointerFormat, expectedFmt);
      assert.equal(image.metadata.chainedFixups?.pointerFormatsBySegment?.__DATA_CONST, expectedFmt);

      const analysis = analysisFromBinaryImage(image);
      const symIdx = new SymbolIndex(analysis);

      let matched = 0;
      for (const [imp, expectedName] of expectedMethods) {
        if (symIdx.nameAt(imp) === expectedName) matched++;
      }
      const rate = matched / expectedMethods.size;
      assert.ok(rate >= 0.99, `${mode} recovery rate ${(rate * 100).toFixed(1)}% < 99% (${matched}/${expectedMethods.size})`);
    }
  });

  it('decodes arm64e authenticated PAC rebase pointers even when pointerFormat is null (no LC_DYLD_CHAINED_FIXUPS)', () => {
    const { buf, expectedMethods } = buildSyntheticObjcMachO({
      mode: 'arm64e-format12',
      includeChainedFixups: false,
      classCount: 6,
    });

    const image = parseMachO(buf);
    assert.equal(image.metadata.chainedFixups, undefined);

    const directRes = resolveStrippedObjcMethods({
      image,
      pointerFormat: null,
      stripPac: true,
    });
    assert.equal(directRes.methodsByIMP.size, expectedMethods.size);

    const analysis = analysisFromBinaryImage(image);
    const symIdx = new SymbolIndex(analysis);
    let matched = 0;
    for (const [imp, expectedName] of expectedMethods) {
      if (symIdx.nameAt(imp) === expectedName) matched++;
    }
    assert.equal(matched, expectedMethods.size);
  });

  it('preserves unstripped LC_SYMTAB symbol names over priority-5 ObjC metadata names', () => {
    // First build once to discover exact IMP VAs
    const probe = buildSyntheticObjcMachO({ mode: 'arm64e-format12', classCount: 4 });
    const imps = [...probe.expectedMethods.keys()];
    const override0 = { name: '_custom_symtab_instance_fn', address: imps[0] };
    const override1 = { name: '_custom_symtab_class_fn', address: imps[3] };

    const { buf, expectedMethods } = buildSyntheticObjcMachO({
      mode: 'arm64e-format12',
      classCount: 4,
      symtabOverrides: [override0, override1],
    });

    const image = parseMachO(buf);
    const analysis = analysisFromBinaryImage(image);
    const symIdx = new SymbolIndex(analysis);

    // Real symtab symbols MUST win
    assert.equal(symIdx.nameAt(override0.address), override0.name);
    assert.equal(symIdx.nameAt(override1.address), override1.name);

    // Remaining stripped methods still resolve via ObjC metadata
    for (const [imp, expectedName] of expectedMethods) {
      if (imp === override0.address || imp === override1.address) continue;
      assert.equal(symIdx.nameAt(imp), expectedName);
    }
  });

  it('supports source-backed BinaryImage (MemoryByteSource with discardBytes) and fails safely on async-only sources', () => {
    const { buf, expectedMethods } = buildSyntheticObjcMachO({
      mode: 'arm64e-format12',
      classCount: 4,
    });

    // MemoryByteSource with discardBytes: true
    const memImage = parseMachO(buf);
    memImage.attachSource(new MemoryByteSource(buf), { discardBytes: true });
    assert.equal(memImage.bytes, null);
    const memSymIdx = new SymbolIndex(analysisFromBinaryImage(memImage));
    for (const [imp, expectedName] of expectedMethods) {
      assert.equal(memSymIdx.nameAt(imp), expectedName);
    }

    // Async-only ByteSource (no .bytes) must not throw or break analysis
    class AsyncOnlySource extends ByteSource {
      constructor(size) { super(size); }
      async read(off, len) { return buf.subarray(Number(off), Number(off) + len); }
    }
    const asyncImage = parseMachO(buf);
    asyncImage.attachSource(new AsyncOnlySource(BigInt(buf.byteLength)), { discardBytes: true });
    assert.equal(asyncImage.bytes, null);
    const asyncAnalysis = analysisFromBinaryImage(asyncImage);
    assert.equal(asyncAnalysis.symbolCount, 0);
  });
});
