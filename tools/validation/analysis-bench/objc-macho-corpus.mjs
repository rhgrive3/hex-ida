import { mkdir, writeFile } from 'node:fs/promises';
import path from 'node:path';

const MH_MAGIC_64 = 0xfeedfacf;
const CPU_TYPE_ARM64 = 0x0100000c;
const MH_EXECUTE = 2;
const MH_PIE = 0x200000;
const LC_SEGMENT_64 = 0x19;
const LC_SYMTAB = 0x02;

const S_REGULAR = 0x0;
const S_CSTRING_LITERALS = 0x2;
const S_LITERAL_POINTERS = 0x5;
const S_ATTR_PURE_INSTRUCTIONS = 0x80000000;
const S_ATTR_SOME_INSTRUCTIONS = 0x00000400;

function alignUp(val, align) {
  return (val + align - 1) & ~(align - 1);
}

function encodeAdrp(rd, pcVa, targetVa) {
  const pcPage = BigInt(pcVa) & ~0xfffn;
  const targetPage = BigInt(targetVa) & ~0xfffn;
  const imm = Number((targetPage - pcPage) >> 12n);
  const immlo = imm & 0x3;
  const immhi = (imm >> 2) & 0x7ffff;
  return (0x90000000 | (immlo << 29) | (immhi << 5) | (rd & 0x1f)) >>> 0;
}

function encodeAddImm12(rd, rn, imm12) {
  return (0x91000000 | ((imm12 & 0xfff) << 10) | ((rn & 0x1f) << 5) | (rd & 0x1f)) >>> 0;
}

function encodeLdrUoff64(rt, rn, offsetBytes) {
  const imm12 = (offsetBytes >>> 3) & 0xfff;
  return (0xf9400000 | (imm12 << 10) | ((rn & 0x1f) << 5) | (rt & 0x1f)) >>> 0;
}

function encodeMovzW(rd, imm16) {
  return (0x52800000 | ((imm16 & 0xffff) << 5) | (rd & 0x1f)) >>> 0;
}

const INSN_STP_FP_LR = 0xa9bf7bfd;
const INSN_MOV_FP_SP = 0x910003fd;
const INSN_LDP_FP_LR = 0xa8c17bfd;
const INSN_RET = 0xd65f03c0;

export const OBJC_CORPUS_CASES = [
  { id: 'objc-basic-small', classCount: 3, methodsPerClass: 3, classMethodsPerClass: 1, useRelativeMethods: false, withCategories: false },
  { id: 'objc-basic-rel', classCount: 3, methodsPerClass: 3, classMethodsPerClass: 1, useRelativeMethods: true, withCategories: false },
  { id: 'objc-cat-small', classCount: 4, methodsPerClass: 4, classMethodsPerClass: 1, useRelativeMethods: false, withCategories: true },
  { id: 'objc-cat-rel', classCount: 4, methodsPerClass: 4, classMethodsPerClass: 1, useRelativeMethods: true, withCategories: true },
  { id: 'objc-medium-ptr', classCount: 6, methodsPerClass: 5, classMethodsPerClass: 2, useRelativeMethods: false, withCategories: true },
  { id: 'objc-medium-rel', classCount: 6, methodsPerClass: 5, classMethodsPerClass: 2, useRelativeMethods: true, withCategories: true },
  { id: 'objc-dense-ptr', classCount: 8, methodsPerClass: 6, classMethodsPerClass: 2, useRelativeMethods: false, withCategories: true },
  { id: 'objc-dense-rel', classCount: 8, methodsPerClass: 6, classMethodsPerClass: 2, useRelativeMethods: true, withCategories: true },
  { id: 'objc-large-ptr', classCount: 12, methodsPerClass: 6, classMethodsPerClass: 2, useRelativeMethods: false, withCategories: true },
  { id: 'objc-large-rel', classCount: 12, methodsPerClass: 6, classMethodsPerClass: 2, useRelativeMethods: true, withCategories: true },
];

/**
 * Build a valid stripped ARM64 Mach-O binary containing:
 * - __TEXT: __text (real ARM64 machine code with ADRP+ADD/LDR refs), __cstring,
 *   __objc_methname, __objc_classname, __objc_methtype
 * - __DATA: __objc_classlist, __objc_catlist, __objc_classrefs, __objc_selrefs,
 *   __cfstring, __objc_const, __objc_data
 * - LC_SYMTAB with nsyms = 0, strsize = 0 (fully stripped)
 */
export async function buildStrippedObjcMacho(caseDef, outDir) {
  await mkdir(outDir, { recursive: true });
  const binPath = path.join(outDir, `${caseDef.id}.macho`);

  const TEXT_VM = 0x100000000n;
  const DATA_VM = 0x100010000n;
  const TEXT_FILE_OFF = 0;
  const DATA_FILE_OFF = 0x10000;
  const TOTAL_FILE_SIZE = 0x20000;

  const buf = new Uint8Array(TOTAL_FILE_SIZE);
  const dv = new DataView(buf.buffer);
  const enc = new TextEncoder();

  const w32 = (off, v) => dv.setUint32(off, Number(v) >>> 0, true);
  const wi32 = (off, v) => dv.setInt32(off, Number(v) | 0, true);
  const w64 = (off, v) => dv.setBigUint64(off, BigInt(v), true);
  const wStr = (off, s) => {
    const b = enc.encode(s);
    buf.set(b, off);
    buf[off + b.length] = 0;
    return b.length + 1;
  };
  const wFixed16 = (off, s) => {
    buf.fill(0, off, off + 16);
    const b = enc.encode(s);
    buf.set(b.subarray(0, 16), off);
  };

  // Layout inside __TEXT (after header + load commands; header+LCs < 0x1000)
  let textCodeCursor = 0x1000;
  let cstringCursor = 0x8000;
  let methnameCursor = 0xa000;
  let classnameCursor = 0xc000;
  let methtypeCursor = 0xd000;

  // Layout inside __DATA (file offset 0x10000 == DATA_VM)
  let classlistCursor = 0x10000;
  let catlistCursor = 0x10400;
  let classrefsCursor = 0x10800;
  let selrefsCursor = 0x10c00;
  let cfstringCursor = 0x11000;
  let objcConstCursor = 0x12000;
  let objcDataCursor = 0x18000;

  const textVa = (fileOff) => TEXT_VM + BigInt(fileOff - TEXT_FILE_OFF);
  const dataVa = (fileOff) => DATA_VM + BigInt(fileOff - DATA_FILE_OFF);

  const gtMethods = [];
  const gtClasses = [];
  const gtClassRefs = [];
  const gtStrings = [];
  const gtStringXrefs = [];

  const internCString = (s) => {
    const off = cstringCursor;
    const len = wStr(off, s);
    cstringCursor += len;
    const va = textVa(off);
    gtStrings.push({ va, text: s, section: '__cstring' });
    return { off, va, len: s.length };
  };
  const internMethName = (s) => {
    const off = methnameCursor;
    const len = wStr(off, s);
    methnameCursor += len;
    const va = textVa(off);
    gtStrings.push({ va, text: s, section: '__objc_methname' });
    return { off, va };
  };
  const internClassName = (s) => {
    const off = classnameCursor;
    const len = wStr(off, s);
    classnameCursor += len;
    const va = textVa(off);
    gtStrings.push({ va, text: s, section: '__objc_classname' });
    return { off, va };
  };
  const internMethType = (s) => {
    const off = methtypeCursor;
    const len = wStr(off, s);
    methtypeCursor += len;
    return { off, va: textVa(off) };
  };

  const typeObj = internMethType('@16@0:8');
  const typeVoid = internMethType('v16@0:8');

  const emitMethodCode = (strVa, classRefSlotVa, immVal) => {
    const startOff = textCodeCursor;
    const startVa = textVa(startOff);
    const insns = [
      INSN_STP_FP_LR,
      INSN_MOV_FP_SP,
      encodeAdrp(0, textVa(startOff + 8), strVa),
      encodeAddImm12(0, 0, Number(strVa & 0xfffn)),
      encodeAdrp(1, textVa(startOff + 16), classRefSlotVa),
      encodeLdrUoff64(1, 1, Number(classRefSlotVa & 0xfffn)),
      encodeMovzW(0, immVal),
      INSN_LDP_FP_LR,
      INSN_RET,
    ];
    for (let i = 0; i < insns.length; i++) {
      w32(startOff + i * 4, insns[i]);
    }
    gtStringXrefs.push({ siteVa: textVa(startOff + 12), targetVa: strVa });
    textCodeCursor = alignUp(startOff + insns.length * 4, 16);
    return startVa;
  };

  const emitMethodList = (methods) => {
    if (methods.length === 0) return 0n;
    const listOff = alignUp(objcConstCursor, 8);
    const listVa = dataVa(listOff);
    if (caseDef.useRelativeMethods) {
      // entsize = 0x8000000c (relative small-list: 12B per entry, direct selector or selref)
      // Wait: check if relative directSelector (0x40000000) or selref:
      // Use directSelector (0x80000000 | 0x40000000 | 12) so nameOff points directly to __objc_methname!
      w32(listOff + 0, (0x80000000 | 0x40000000 | 12) >>> 0);
      w32(listOff + 4, methods.length);
      for (let i = 0; i < methods.length; i++) {
        const entOff = listOff + 8 + i * 12;
        const nameFieldVa = dataVa(entOff + 0);
        const typesFieldVa = dataVa(entOff + 4);
        const impFieldVa = dataVa(entOff + 8);
        wi32(entOff + 0, Number(methods[i].selVa - nameFieldVa));
        wi32(entOff + 4, Number(methods[i].typeVa - typesFieldVa));
        wi32(entOff + 8, Number(methods[i].imp - impFieldVa));
      }
      objcConstCursor = alignUp(listOff + 8 + methods.length * 12, 8);
    } else {
      w32(listOff + 0, 24);
      w32(listOff + 4, methods.length);
      for (let i = 0; i < methods.length; i++) {
        const entOff = listOff + 8 + i * 24;
        w64(entOff + 0, methods[i].selVa);
        w64(entOff + 8, methods[i].typeVa);
        w64(entOff + 16, methods[i].imp);
      }
      objcConstCursor = alignUp(listOff + 8 + methods.length * 24, 8);
    }
    return listVa;
  };

  const emitClassRo = ({ nameVa, methodsVa, instanceSize, flags }) => {
    const roOff = alignUp(objcConstCursor, 8);
    const roVa = dataVa(roOff);
    w32(roOff + 0, flags);
    w32(roOff + 4, 8);
    w32(roOff + 8, instanceSize);
    w32(roOff + 12, 0);
    w64(roOff + 16, 0n); // ivarLayout
    w64(roOff + 24, nameVa);
    w64(roOff + 32, methodsVa);
    w64(roOff + 40, 0n); // baseProtocols
    w64(roOff + 48, 0n); // ivars
    w64(roOff + 56, 0n); // weakIvarLayout
    w64(roOff + 64, 0n); // baseProperties
    objcConstCursor = alignUp(roOff + 72, 8);
    return roVa;
  };

  let prevClassVa = 0n;
  let firstClassInfo = null;

  for (let c = 0; c < caseDef.classCount; c++) {
    const clsName = `Cls${c}`;
    const clsNameInfo = internClassName(clsName);

    // Reserve classref slot for this class
    const classRefSlotOff = classrefsCursor;
    const classRefSlotVa = dataVa(classRefSlotOff);
    classrefsCursor += 8;

    const instMethods = [];
    for (let m = 0; m < caseDef.methodsPerClass; m++) {
      const selName = `make${m}`;
      const selInfo = internMethName(selName);
      w64(selrefsCursor, selInfo.va);
      selrefsCursor += 8;
      const strInfo = internCString(`hex_bench_str_${c}_${m}`);
      const imp = emitMethodCode(strInfo.va, classRefSlotVa, c * 100 + m);
      instMethods.push({ sel: selName, selVa: selInfo.va, typeVa: typeObj.va, imp });
      gtMethods.push({ name: `-[${clsName} ${selName}]`, imp, className: clsName, selector: selName, isClassMethod: false });
    }

    const clsMethods = [];
    for (let m = 0; m < caseDef.classMethodsPerClass; m++) {
      const selName = `shared${m}`;
      const selInfo = internMethName(selName);
      w64(selrefsCursor, selInfo.va);
      selrefsCursor += 8;
      const strInfo = internCString(`hex_bench_cls_${c}_${m}`);
      const imp = emitMethodCode(strInfo.va, classRefSlotVa, c * 100 + 50 + m);
      clsMethods.push({ sel: selName, selVa: selInfo.va, typeVa: typeVoid.va, imp });
      gtMethods.push({ name: `+[${clsName} ${selName}]`, imp, className: clsName, selector: selName, isClassMethod: true });
    }

    // CFString entry referencing a cstring
    const cfStr = internCString(`CFBench_${clsName}_token`);
    w64(cfstringCursor + 0, 0n);
    w64(cfstringCursor + 8, 0x07c8n);
    w64(cfstringCursor + 16, cfStr.va);
    w64(cfstringCursor + 24, BigInt(cfStr.len));
    cfstringCursor += 32;

    const instMethodsVa = emitMethodList(instMethods);
    const clsMethodsVa = emitMethodList(clsMethods);
    const instRoVa = emitClassRo({ nameVa: clsNameInfo.va, methodsVa: instMethodsVa, instanceSize: 24, flags: 0 });
    const metaRoVa = emitClassRo({ nameVa: clsNameInfo.va, methodsVa: clsMethodsVa, instanceSize: 40, flags: 1 });

    // Metaclass + Class in __objc_data
    const metaOff = alignUp(objcDataCursor, 8);
    const metaVa = dataVa(metaOff);
    w64(metaOff + 0, metaVa);
    w64(metaOff + 8, 0n);
    w64(metaOff + 16, 0n);
    w64(metaOff + 24, 0n);
    w64(metaOff + 32, metaRoVa);

    const clsOff = metaOff + 40;
    const clsVa = dataVa(clsOff);
    w64(clsOff + 0, metaVa);
    w64(clsOff + 8, prevClassVa);
    w64(clsOff + 16, 0n);
    w64(clsOff + 24, 0n);
    w64(clsOff + 32, instRoVa);
    objcDataCursor = alignUp(clsOff + 40, 8);

    // Populate __objc_classlist and __objc_classrefs
    w64(classlistCursor, clsVa);
    classlistCursor += 8;
    w64(classRefSlotOff, clsVa);

    gtClasses.push({ name: clsName, addr: clsVa, superAddr: prevClassVa });
    gtClassRefs.push({ slotVa: classRefSlotVa, className: clsName, classAddr: clsVa });
    if (!firstClassInfo) firstClassInfo = { name: clsName, va: clsVa };
    prevClassVa = clsVa;
  }

  // Optional category on Cls0
  if (caseDef.withCategories && firstClassInfo) {
    const catNameInfo = internClassName('BenchCat');
    const catSel = 'catMethod0';
    const catSelInfo = internMethName(catSel);
    const catStr = internCString('hex_bench_cat_0');
    const catImp = emitMethodCode(catStr.va, dataVa(0x10800), 999);
    const catMethodsVa = emitMethodList([{ sel: catSel, selVa: catSelInfo.va, typeVa: typeObj.va, imp: catImp }]);

    const catOff = alignUp(objcConstCursor, 8);
    const catVa = dataVa(catOff);
    w64(catOff + 0, catNameInfo.va);
    w64(catOff + 8, firstClassInfo.va);
    w64(catOff + 16, catMethodsVa);
    w64(catOff + 24, 0n);
    w64(catOff + 32, 0n);
    w64(catOff + 40, 0n);
    w64(catOff + 48, 0n);
    objcConstCursor = alignUp(catOff + 56, 8);

    w64(catlistCursor, catVa);
    catlistCursor += 8;
    gtMethods.push({
      name: `-[${firstClassInfo.name}(BenchCat) ${catSel}]`,
      imp: catImp,
      className: firstClassInfo.name,
      selector: catSel,
      isClassMethod: false,
      isCategory: true,
    });
  }

  // Build Mach-O header & load commands at file offset 0
  const textSections = [
    { sect: '__text', seg: '__TEXT', addr: textVa(0x1000), size: BigInt(textCodeCursor - 0x1000), off: 0x1000, align: 4, flags: (S_ATTR_PURE_INSTRUCTIONS | S_ATTR_SOME_INSTRUCTIONS) >>> 0 },
    { sect: '__cstring', seg: '__TEXT', addr: textVa(0x8000), size: BigInt(cstringCursor - 0x8000), off: 0x8000, align: 0, flags: S_CSTRING_LITERALS },
    { sect: '__objc_methname', seg: '__TEXT', addr: textVa(0xa000), size: BigInt(methnameCursor - 0xa000), off: 0xa000, align: 0, flags: S_CSTRING_LITERALS },
    { sect: '__objc_classname', seg: '__TEXT', addr: textVa(0xc000), size: BigInt(classnameCursor - 0xc000), off: 0xc000, align: 0, flags: S_CSTRING_LITERALS },
    { sect: '__objc_methtype', seg: '__TEXT', addr: textVa(0xd000), size: BigInt(methtypeCursor - 0xd000), off: 0xd000, align: 0, flags: S_CSTRING_LITERALS },
  ];

  const dataSections = [
    { sect: '__objc_classlist', seg: '__DATA', addr: dataVa(0x10000), size: BigInt(classlistCursor - 0x10000), off: 0x10000, align: 3, flags: S_REGULAR },
    ...(catlistCursor > 0x10400 ? [{ sect: '__objc_catlist', seg: '__DATA', addr: dataVa(0x10400), size: BigInt(catlistCursor - 0x10400), off: 0x10400, align: 3, flags: S_REGULAR }] : []),
    { sect: '__objc_classrefs', seg: '__DATA', addr: dataVa(0x10800), size: BigInt(classrefsCursor - 0x10800), off: 0x10800, align: 3, flags: S_REGULAR },
    { sect: '__objc_selrefs', seg: '__DATA', addr: dataVa(0x10c00), size: BigInt(selrefsCursor - 0x10c00), off: 0x10c00, align: 3, flags: S_LITERAL_POINTERS },
    { sect: '__cfstring', seg: '__DATA', addr: dataVa(0x11000), size: BigInt(cfstringCursor - 0x11000), off: 0x11000, align: 3, flags: S_REGULAR },
    { sect: '__objc_const', seg: '__DATA', addr: dataVa(0x12000), size: BigInt(objcConstCursor - 0x12000), off: 0x12000, align: 3, flags: S_REGULAR },
    { sect: '__objc_data', seg: '__DATA', addr: dataVa(0x18000), size: BigInt(objcDataCursor - 0x18000), off: 0x18000, align: 3, flags: S_REGULAR },
  ];

  const lcPagezeroSize = 72;
  const lcTextSize = 72 + textSections.length * 80;
  const lcDataSize = 72 + dataSections.length * 80;
  const lcSymtabSize = 24;
  const sizeofcmds = lcPagezeroSize + lcTextSize + lcDataSize + lcSymtabSize;

  // mach_header_64 (32B)
  w32(0, MH_MAGIC_64);
  w32(4, CPU_TYPE_ARM64);
  w32(8, 0);
  w32(12, MH_EXECUTE);
  w32(16, 4); // ncmds
  w32(20, sizeofcmds);
  w32(24, MH_PIE);
  w32(28, 0);

  let cur = 32;
  const writeSegment64 = (segname, vmaddr, vmsize, fileoff, filesize, maxprot, initprot, sections) => {
    const cmdsize = 72 + sections.length * 80;
    w32(cur + 0, LC_SEGMENT_64);
    w32(cur + 4, cmdsize);
    wFixed16(cur + 8, segname);
    w64(cur + 24, vmaddr);
    w64(cur + 32, vmsize);
    w64(cur + 40, fileoff);
    w64(cur + 48, filesize);
    w32(cur + 56, maxprot);
    w32(cur + 60, initprot);
    w32(cur + 64, sections.length);
    w32(cur + 68, 0);
    let sOff = cur + 72;
    for (const s of sections) {
      wFixed16(sOff + 0, s.sect);
      wFixed16(sOff + 16, s.seg);
      w64(sOff + 32, s.addr);
      w64(sOff + 40, s.size);
      w32(sOff + 48, s.off);
      w32(sOff + 52, s.align);
      w32(sOff + 56, 0);
      w32(sOff + 60, 0);
      w32(sOff + 64, s.flags);
      w32(sOff + 68, 0);
      w32(sOff + 72, 0);
      w32(sOff + 76, 0);
      sOff += 80;
    }
    cur += cmdsize;
  };

  writeSegment64('__PAGEZERO', 0n, TEXT_VM, 0n, 0n, 0, 0, []);
  writeSegment64('__TEXT', TEXT_VM, 0x10000n, 0n, 0x10000n, 5, 5, textSections);
  writeSegment64('__DATA', DATA_VM, 0x10000n, 0x10000n, 0x10000n, 3, 3, dataSections);

  // LC_SYMTAB (stripped: nsyms = 0, strsize = 0)
  w32(cur + 0, LC_SYMTAB);
  w32(cur + 4, 24);
  w32(cur + 8, 0);
  w32(cur + 12, 0);
  w32(cur + 16, 0);
  w32(cur + 20, 0);

  await writeFile(binPath, buf);
  return {
    binPath,
    gtMethods,
    gtClasses,
    gtClassRefs,
    gtStrings,
    gtStringXrefs,
  };
}
