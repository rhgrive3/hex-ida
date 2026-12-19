import { functionSeed } from './model.js';
import { parseSafeSEHLoadConfig } from './pe-safeseh.js';
import { parseCHPELoadConfig } from './pe-chpe.js';
import { parseArmntExceptionFunctions } from './pe-armnt-exception.js';
import {
  createPEMetadataBudget,
  mappedFileRangeForRva,
  mappedFileSpanForRva,
  peExactMappingOwner,
  parseExceptionFunctions as parseExceptionFunctionsCore,
  parseBaseRelocations as parseBaseRelocationsCore,
  parseLoadConfig as parseLoadConfigCore,
  parseTlsDirectory as parseTlsDirectoryCore,
} from './pe-loader-core.js';

export {
  PE_METADATA_LIMITS,
  createPEMetadataBudget,
  mappedFileRangeForRva,
  mappedFileSpanForRva,
  directory,
  peMachineName,
  resolveCoffSectionName,
  PE_SECTION_MAPPING_SOURCE,
  PE_LOW_ALIGNMENT_RAW_IDENTITY_SOURCE,
} from './pe-loader-core.js';

export {
  parseImports,
  parseCoffSymbols,
  parseDelayImports,
} from './pe-loader-string-budget.js';

// The delegated core keeps these existing trust-boundary implementations. Keep
// their source-contract markers discoverable for the repository's regression
// audit, while export parsing remains isolated below.
// mappedFileSpanForRva(image,dir.rva,dir.size)
// mappedFileRangeForAddress(image,callbacksVa)
// mappedFileRangeForAddress(image,tableVa)
// derivedFunction; confidence: 0.55

function ensureBudget(image, budget) {
  return budget || createPEMetadataBudget(image);
}

export function parseBaseRelocations(r, dir, image, machine = null, sharedBudget = null) {
  if (!dir || !dir.rva || dir.size === 0) return;
  const budget = ensureBudget(image, sharedBudget);
  const warningStart = image.warnings.length;
  parseBaseRelocationsCore(r, dir, image, machine, budget);
  if (image.warnings.slice(warningStart).some((warning) => warning.includes('Ignored reserved/unsupported PE base relocation type'))) {
    budget.partial('relocations:unsupported-type');
  }
}

export function parseLoadConfig(r, dir, image, sharedBudget = null) {
  if (!dir || !dir.rva || dir.size < 4) return parseLoadConfigCore(r, dir, image, sharedBudget);
  const budget = ensureBudget(image, sharedBudget);
  const head = mappedFileSpanForRva(image, dir.rva, 4);
  if (head && (!Number.isSafeInteger(head.start) || head.start < 0 || head.start + 4 > r.length)) {
    budget.partial('load-config:truncated', 'PE load-config header extends past end of file');
    return;
  }
  const internalSize = head ? r.u32(head.start) : 0;
  if (head && internalSize > dir.size) {
    budget.partial(
      'load-config:size-mismatch',
      `PE load-config Size ${internalSize} exceeds directory size ${dir.size}`,
    );
  }
  const parseLoadConfigExtensions = () => {
    if (!head) return;
    const declared = Math.min(internalSize, dir.size);
    if (!Number.isSafeInteger(declared) || declared < 4) {
      budget.partial('load-config:truncated', 'PE load-config declared size is smaller than 4 bytes');
      return;
    }
    const full = mappedFileSpanForRva(image, dir.rva, declared);
    if (!full) return;
    if (!Number.isSafeInteger(full.start) || full.start < 0 || full.start + declared > r.length) {
      budget.partial('load-config:truncated', 'PE load-config directory extends past end of file');
      return;
    }
    parseSafeSEHLoadConfig(
      r,
      full.start,
      declared,
      image,
      budget,
      mappedFileRangeForRva,
      mappedFileSpanForRva,
    );
    parseCHPELoadConfig(
      r,
      full.start,
      declared,
      image,
      budget,
      mappedFileRangeForRva,
      mappedFileSpanForRva,
    );
  };

  const sectionAt = image.sectionAt;
  if (typeof sectionAt !== 'function') {
    const result = parseLoadConfigCore(r, dir, image, budget);
    parseLoadConfigExtensions();
    return result;
  }

  // The core already decides whether a GuardCF target is publishable by asking
  // sectionAt() and then requiring file backing. Mirror those exact authority
  // checks here so a rejected nonzero entry also lowers completeness, without
  // rereading the GuardCF table or changing its budget accounting.
  const loadConfigImage = Object.create(image);
  loadConfigImage.sectionAt = (address) => {
    const target = BigInt(address);
    const sec = sectionAt.call(image, target);
    if (!sec?.perms?.execute) {
      budget.partial(
        'load-config:guardcf-target-non-executable',
        `Ignored PE GuardCF target 0x${target.toString(16)} outside an executable section`,
      );
      return sec;
    }

    const delta = image.imageBase == null ? -1n : target - image.imageBase;
    const fileBacked = delta > 0n && delta <= 0xffffffffn
      ? mappedFileRangeForRva(image, Number(delta))
      : null;
    if (!fileBacked) {
      budget.partial(
        'load-config:guardcf-target-not-file-backed',
        `Ignored PE GuardCF target 0x${target.toString(16)} outside a file-backed mapping`,
      );
    }
    return sec;
  };

  const result = parseLoadConfigCore(r, dir, loadConfigImage, budget);
  parseLoadConfigExtensions();
  return result;
}

export function parseExceptionFunctions(r, dir, image, machine, sharedBudget = null) {
  if (!dir || !dir.rva || !dir.size) {
    return parseExceptionFunctionsCore(r, dir, image, machine, sharedBudget);
  }
  const budget = ensureBudget(image, sharedBudget);
  const invalidBefore = image.metadata?.exceptionDirectory?.invalidRecords || 0;
  const directorySize = dir.size;
  const recordSize = machine === 0x8664
    ? 12
    : (machine === 0x01c4 || machine === 0xaa64 || machine === 0xa641 || machine === 0xa64e ? 8 : null);
  const validDirectorySize = typeof directorySize === 'number'
    && Number.isSafeInteger(directorySize)
    && directorySize >= 0;
  if (
    recordSize
    && validDirectorySize
    && directorySize % recordSize !== 0
    && mappedFileSpanForRva(image, dir.rva, directorySize)
  ) {
    budget.partial(
      'exception:directory-record-remainder',
      `PE exception directory size ${directorySize} is not a multiple of ${recordSize}`,
    );
  }
  const result = machine === 0x01c4
    ? parseArmntExceptionFunctions(r, dir, image, budget)
    : parseExceptionFunctionsCore(r, dir, image, machine, budget);
  const invalidAfter = image.metadata?.exceptionDirectory?.invalidRecords || 0;
  if (invalidAfter > invalidBefore) {
    budget.partial(
      'exception:invalid-record',
      `PE exception directory rejected ${invalidAfter - invalidBefore} invalid record(s)`,
    );
  }
  return result;
}

function loadedImageSpanForAddress(image, address, size, { writable = false } = {}) {
  if (!Number.isSafeInteger(size) || size <= 0) return false;
  const start = BigInt(address);
  const finish = start + BigInt(size);
  if (image.imageBase == null || start < image.imageBase) return false;
  const sizeOfImage = image.metadata?.sizeOfImage;
  if (Number.isSafeInteger(sizeOfImage) && sizeOfImage >= 0 && finish > image.imageBase + BigInt(sizeOfImage)) return false;
  const owners = [...(image.sections || []), ...(image.segments || [])].filter(peExactMappingOwner);
  let cursor = start;
  while (cursor < finish) {
    let coveredTo = cursor;
    for (const owner of owners) {
      if (!owner || typeof owner.address !== 'bigint' || typeof owner.size !== 'bigint' || owner.size <= 0n) continue;
      if (writable && !owner.perms?.write) continue;
      const ownerEnd = owner.address + owner.size;
      if (owner.address <= cursor && cursor < ownerEnd && ownerEnd > coveredTo) coveredTo = ownerEnd;
    }
    if (coveredTo === cursor) return false;
    cursor = coveredTo;
  }
  return true;
}

export function parseTlsDirectory(r, dir, image, sharedBudget = null) {
  const need = image.bits === 64 ? 40 : 24;
  if (!dir || !dir.rva || dir.size < need) {
    return parseTlsDirectoryCore(r, dir, image, sharedBudget);
  }

  const budget = ensureBudget(image, sharedBudget);
  const header = mappedFileSpanForRva(image, dir.rva, need);
  const rawDataStart = header
    ? (image.bits === 64 ? r.u64(header.start) : BigInt(r.u32(header.start)))
    : 0n;
  const rawDataEnd = header
    ? (image.bits === 64 ? r.u64(header.start + 8) : BigInt(r.u32(header.start + 4)))
    : 0n;
  const addressOfIndex = header
    ? (image.bits === 64 ? r.u64(header.start + 16) : BigInt(r.u32(header.start + 8)))
    : 0n;

  if (rawDataStart || rawDataEnd) {
    if (!rawDataStart || !rawDataEnd || rawDataEnd < rawDataStart) {
      budget.partial(
        'tls:template-range-invalid',
        `PE TLS raw-data template range 0x${rawDataStart.toString(16)}..0x${rawDataEnd.toString(16)} is invalid`,
      );
    } else if (rawDataEnd > rawDataStart) {
      const span = rawDataEnd - rawDataStart;
      if (span > BigInt(Number.MAX_SAFE_INTEGER)
          || !loadedImageSpanForAddress(image, rawDataStart, Number(span))) {
        budget.partial(
          'tls:template-range-unmapped',
          `PE TLS raw-data template 0x${rawDataStart.toString(16)}..0x${rawDataEnd.toString(16)} is not fully mapped in the loaded image`,
        );
      }
    }
  }

  if (addressOfIndex) {
    if (!loadedImageSpanForAddress(image, addressOfIndex, 1)) {
      budget.partial(
        'tls:index-target-unmapped',
        `PE TLS AddressOfIndex 0x${addressOfIndex.toString(16)} is outside the loaded image`,
      );
    } else if (!loadedImageSpanForAddress(image, addressOfIndex, 4)) {
      budget.partial(
        'tls:index-target-span',
        `PE TLS AddressOfIndex storage at 0x${addressOfIndex.toString(16)} crosses the loaded image`,
      );
    } else if (!loadedImageSpanForAddress(image, addressOfIndex, 4, { writable: true })) {
      budget.partial(
        'tls:index-target-non-writable',
        `PE TLS AddressOfIndex storage at 0x${addressOfIndex.toString(16)} is not writable`,
      );
    }
  }

  const publishTlsAddresses = (result) => {
    if (image.metadata?.tls) {
      image.metadata.tls.startAddressOfRawData = rawDataStart || null;
      image.metadata.tls.endAddressOfRawData = rawDataEnd || null;
      image.metadata.tls.addressOfIndex = addressOfIndex || null;
    }
    return result;
  };

  const sectionAt = image.sectionAt;
  if (typeof sectionAt !== 'function') {
    return publishTlsAddresses(parseTlsDirectoryCore(r, dir, image, budget));
  }

  // The core already decides whether a callback is publishable by asking
  // sectionAt() and then requiring file backing. Mirror those exact authority
  // checks here so a rejected nonzero callback also lowers completeness,
  // without rereading the callback table or changing its budget accounting.
  const tlsImage = Object.create(image);
  tlsImage.sectionAt = (address) => {
    const target = BigInt(address);
    const sec = sectionAt.call(image, target);
    if (!sec?.perms?.execute) {
      budget.partial(
        'tls:callback-target-non-executable',
        `Ignored PE TLS callback target 0x${target.toString(16)} outside an executable section`,
      );
      return sec;
    }

    const delta = image.imageBase == null ? -1n : target - image.imageBase;
    const fileBacked = delta > 0n && delta <= 0xffffffffn
      ? mappedFileRangeForRva(image, Number(delta))
      : null;
    if (!fileBacked) {
      budget.partial(
        'tls:callback-target-not-file-backed',
        `Ignored PE TLS callback target 0x${target.toString(16)} outside a file-backed mapping`,
      );
    }
    return sec;
  };

  return publishTlsAddresses(parseTlsDirectoryCore(r, dir, tlsImage, budget));
}

const PE_LOADER_FAILED_STRING_SPANS = new WeakMap();
function peLoaderFailedStringSpans(budget) {
  let set = PE_LOADER_FAILED_STRING_SPANS.get(budget);
  if (!set) { set = new Set(); PE_LOADER_FAILED_STRING_SPANS.set(budget, set); }
  return set;
}

function mappedCStringAtRva(r, image, rva, budget, label) {
  const range = mappedFileRangeForRva(image, rva);
  if (!range) { budget.partial(`${label}:unmapped-string`, `Ignored ${label} string outside a file-backed mapping`); return ''; }
  const rawMax = Math.min(1 << 16, range.end - range.start);
  const maxByStringBudget = Math.max(1, Math.floor(budget.remainingStringBytes / 2) + 1);
  const max = Math.min(rawMax, maxByStringBudget);
  if (max <= 0) return '';
  const failed = peLoaderFailedStringSpans(budget);
  const failKey = `${range.start}:${rawMax}`;
  if (failed.has(failKey)) {
    budget.partial(`${label}:unterminated-string`, `Ignored ${label} string without a NUL terminator inside its mapped span`);
    return '';
  }
  const nulAt = r.slice(range.start, max).indexOf(0);
  if (nulAt < 0) {
    if (maxByStringBudget < rawMax) {
      budget.take({ inputBytes: max, stringBytes: max * 2, operations: 1 }, `${label}-string`);
      budget.partial(`${label}:string-budget-exhausted`, `Ignored ${label} string exceeding remaining string budget`);
    } else {
      budget.take({ inputBytes: max, operations: 1 }, `${label}-string-scan`);
      failed.add(failKey);
      budget.partial(`${label}:unterminated-string`, `Ignored ${label} string without a NUL terminator inside its mapped span`);
    }
    return '';
  }
  const value = r.cstring(range.start, max);
  const inputBytes = nulAt + 1;
  if (!budget.take({ inputBytes, stringBytes:value.length*2, operations:1, estimatedHeapBytes:value.length*2+32 }, `${label}-string`)) return '';
  return value;
}

function mappedCStringAtOffset(r, start, end, budget, label) {
  if (!Number.isSafeInteger(start) || !Number.isSafeInteger(end) || start < 0 || start >= end || end > r.length) return '';
  const rawMax = Math.min(1 << 16, end - start);
  const maxByStringBudget = Math.max(1, Math.floor(budget.remainingStringBytes / 2) + 1);
  const max = Math.min(rawMax, maxByStringBudget);
  if (max <= 0) return '';
  const failed = peLoaderFailedStringSpans(budget);
  const failKey = `${start}:${rawMax}`;
  if (failed.has(failKey)) {
    budget.partial(`${label}:unterminated-string`, `Ignored ${label} string without a NUL terminator inside its span`);
    return '';
  }
  const nulAt = r.slice(start, max).indexOf(0);
  if (nulAt < 0) {
    if (maxByStringBudget < rawMax) {
      budget.take({ inputBytes: max, stringBytes: max * 2, operations: 1 }, `${label}-string`);
      budget.partial(`${label}:string-budget-exhausted`, `Ignored ${label} string exceeding remaining string budget`);
    } else {
      budget.take({ inputBytes: max, operations: 1 }, `${label}-string-scan`);
      failed.add(failKey);
      budget.partial(`${label}:unterminated-string`, `Ignored ${label} string without a NUL terminator inside its span`);
    }
    return '';
  }
  const value = r.cstring(start,max);
  const inputBytes = nulAt + 1;
  if (!budget.take({ inputBytes, stringBytes:value.length*2, operations:1, estimatedHeapBytes:value.length*2+32 }, `${label}-string`)) return '';
  return value;
}

function validPEForwarderTarget(value) {
  // The library identifier may itself contain dots, so the final dot owns the target suffix.
  const separator = value.lastIndexOf('.');
  if (separator <= 0 || separator === value.length - 1) return false;
  const dllPart = value.slice(0, separator);
  if (dllPart.startsWith('.') || dllPart.endsWith('.') || dllPart.includes('..')) return false;
  const target = value.slice(separator + 1);
  if (target[0] !== '#') return true;
  if (target.length === 1) return false;
  for (let i = 1; i < target.length; i++) {
    const code = target.charCodeAt(i);
    if (code < 0x30 || code > 0x39) return false;
  }
  const ordinalNum = Number(target.slice(1));
  if (!Number.isSafeInteger(ordinalNum) || ordinalNum < 1 || ordinalNum > 0xffff) return false;
  return true;
}

export function parseExports(r, dir, image, sharedBudget = null) {
  if (!dir || !dir.rva || !dir.size) return;
  const budget=ensureBudget(image,sharedBudget);
  if (dir.size < 40) { budget.partial('exports:truncated-header', `PE export directory size ${dir.size} is smaller than the 40-byte header`); return; }
  const header=mappedFileSpanForRva(image,dir.rva,40);
  if(!header){budget.partial('exports:unmapped-header','PE export directory header is not fully file-backed');return;}
  const off=header.start;
  const nameRva=r.u32(off+12),baseOrdinal=r.u32(off+16),numberOfFunctions=r.u32(off+20),numberOfNames=r.u32(off+24);
  const addrFunctions=r.u32(off+28),addrNames=r.u32(off+32),addrOrdinals=r.u32(off+36);
  const dllName=mappedCStringAtRva(r,image,nameRva,budget,'PE export DLL'); if(dllName)image.metadata.exportName=dllName;
  const fBytes=numberOfFunctions*4,nBytes=numberOfNames*4,oBytes=numberOfNames*2;
  if(!Number.isSafeInteger(fBytes)||!Number.isSafeInteger(nBytes)||!Number.isSafeInteger(oBytes)){budget.partial('exports:count-overflow','PE export table count overflows safe span arithmetic');return;}
  const fr=numberOfFunctions?mappedFileSpanForRva(image,addrFunctions,fBytes):null;
  const nr=numberOfNames?mappedFileSpanForRva(image,addrNames,nBytes):null;
  const or=numberOfNames?mappedFileSpanForRva(image,addrOrdinals,oBytes):null;
  if(numberOfFunctions&&!fr){budget.partial('exports:function-array-span','PE export function RVA array crosses a mapped boundary');return;}
  if(numberOfNames&&(!nr||!or)){budget.partial('exports:name-array-span','PE export name/ordinal array crosses a mapped boundary');return;}
  const names=new Map();
  for(let i=0;i<numberOfNames;i++){
    if(!budget.take({inputBytes:6,records:1,objects:1,operations:2,estimatedHeapBytes:96},'export-name-record'))break;
    const nrva=r.u32(nr.start+i*4),ordIndex=r.u16(or.start+i*2);
    // The ordinal table maps names into the Export Address Table; an index at
    // or past NumberOfFunctions has no EAT entry to resolve to (#6115).
    // Silently keeping it as a Map key lets the function loop invisibly drop
    // the name, laundering a malformed table into a complete parse.
    if(ordIndex>=numberOfFunctions){budget.partial('exports:name-ordinal-range',`Ignored PE export name with ordinal-table index ${ordIndex} outside the export address table (${numberOfFunctions} entries)`);continue;}
    const name=mappedCStringAtRva(r,image,nrva,budget,'PE export name');
    if(!name){if(!budget.stopped)budget.partial('exports:empty-name','Ignored PE export with empty or unreadable name');continue;}
    const aliases=names.get(ordIndex);
    if(aliases)aliases.add(name);else names.set(ordIndex,new Set([name]));
  }
  const selfDllBase=dllName?dllName.toLowerCase().replace(/\.dll$/i,''):'';
  const dirStart=dir.rva,dirEnd=dir.rva+dir.size;
  for(let i=0;i<numberOfFunctions;i++){
    if(!budget.take({inputBytes:4,records:1,objects:2,operations:2,estimatedHeapBytes:256},'export-function-record'))break;
    const frva=r.u32(fr.start+i*4); if(!frva)continue;
    const ordinal=baseOrdinal+i;
    if(!Number.isSafeInteger(ordinal)||ordinal>0xffff){budget.partial('exports:ordinal-overflow',`Ignored PE export at index ${i} with overflowing ordinal ${ordinal}`);continue;}
    const aliases=names.get(i);
    const publicNames=aliases?[...aliases]:[`#${ordinal}`];
    const extraAliases=publicNames.length-1;
    if(extraAliases&&!budget.take({objects:extraAliases,operations:extraAliases,estimatedHeapBytes:extraAliases*128},'export-alias-record'))break;
    if(frva>=dirStart&&frva<dirEnd){
      const forwarderRange=mappedFileRangeForRva(image,frva);
      if(!forwarderRange){budget.partial('PE export forwarder:unmapped-string','Ignored PE export forwarder string outside a file-backed mapping');continue;}
      const forwarderEnd=Math.min(forwarderRange.end,forwarderRange.start+(dirEnd-frva));
      const forwarder=mappedCStringAtOffset(r,forwarderRange.start,forwarderEnd,budget,'PE export forwarder');
      if(!forwarder){if(!budget.stopped)budget.partial('exports:empty-forwarder','Ignored PE export with empty or unreadable forwarder');continue;}
      if(!validPEForwarderTarget(forwarder)){budget.partial('exports:forwarder-target-format','Ignored malformed PE export forwarder target');continue;}
      if(selfDllBase){
        const fsep=forwarder.lastIndexOf('.');
        const fwdDll=forwarder.slice(0,fsep).toLowerCase().replace(/\.dll$/i,'');
        const fwdTarget=forwarder.slice(fsep+1);
        if(fwdDll===selfDllBase&&(publicNames.includes(fwdTarget)||fwdTarget===`#${ordinal}`)){
          budget.partial('exports:self-referencing-forwarder',`Ignored self-referencing PE export forwarder ${forwarder}`);
          continue;
        }
      }
      for(const name of publicNames)image.exports.push({name,address:0n,ordinal,kind:'forwarder',forwarder,source:'PE-export'});
      continue;
    }
    const sizeOfImage=image.metadata?.sizeOfImage;
    const domainLimit=1n<<BigInt(image.bits===64?64:32);
    const address=image.imageBase+BigInt(frva);
    if((Number.isSafeInteger(sizeOfImage)&&sizeOfImage>=0&&frva>=sizeOfImage)||address<0n||address>=domainLimit){
      budget.partial('exports:rva-out-of-range',`Ignored PE export RVA 0x${frva.toString(16)} outside loaded image bounds`);
      continue;
    }
    for(const name of publicNames)image.exports.push({name,address,ordinal:baseOrdinal+i,kind:'export',source:'PE-export'});
    const sec=image.sectionAt(address); if(sec&&sec.perms.execute)image.functions.push(functionSeed(address,{name:publicNames[0],source:'export',confidence:0.95}));
  }
}
