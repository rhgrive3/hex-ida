(function installHexX86CapstoneStructured(root) {
  'use strict';

  const ABI = Object.freeze({
    contractVersion:'capstone-5-wasm32-x86-detail/v1',
    capstoneMajor:5,
    capstoneMinor:0,
    instructionSize:240,
    instructionDetailPointer:236,
    instructionBytes:18,
    x86Detail:96,
    operandCount:64,
    operands:72,
    operandStride:48,
    encoding:456,
  });

  const MAX_NAME_CACHE_ENTRIES = 4096;
  const moduleNameCaches = new WeakMap();

  const LEGACY_PREFIX_LUT = new Uint8Array(256);
  for (const byte of [0xf0, 0xf2, 0xf3, 0x2e, 0x36, 0x3e, 0x26, 0x64, 0x65, 0x66, 0x67]) {
    LEGACY_PREFIX_LUT[byte] = 1;
  }
  const EMPTY_UNAVAILABLE_FACTS = Object.freeze([]);
  const VEX_EVEX_UNAVAILABLE_FACTS = Object.freeze(['decoded-vex-evex-bitfields']);
  const INVALID_VECTOR_PREFIX_UNAVAILABLE_FACTS = Object.freeze(['invalid-vector-prefix-combination']);
  const RFLAGS_X87_FAMILIES = new Set(['fcomi', 'fcomip', 'fcompi', 'fucomi', 'fucomip', 'fucompi']);
  const CONDITION_CODES = new Set([
    'e', 'z', 'ne', 'nz', 'a', 'nbe', 'ae', 'nb', 'nc', 'b', 'c', 'nae',
    'be', 'na', 'g', 'nle', 'ge', 'nl', 'l', 'nge', 'le', 'ng',
    's', 'ns', 'o', 'no', 'p', 'pe', 'np', 'po',
  ]);
  const J_ONLY_CONDITION_CODES = new Set(['cxz', 'ecxz', 'rcxz']);

  function u8(M, pointer) {
    if (M.HEAPU8) return M.HEAPU8[pointer];
    return M.getValue(pointer, 'i8') & 0xff;
  }
  function u16(M, pointer) {
    if (M.HEAPU8) return M.HEAPU8[pointer] | (M.HEAPU8[pointer + 1] << 8);
    return M.getValue(pointer, 'i16') & 0xffff;
  }
  function u32(M, pointer) {
    if (M.HEAPU8) {
      return (M.HEAPU8[pointer]
        | (M.HEAPU8[pointer + 1] << 8)
        | (M.HEAPU8[pointer + 2] << 16)
        | (M.HEAPU8[pointer + 3] << 24)) >>> 0;
    }
    return M.getValue(pointer, 'i32') >>> 0;
  }
  function i32(M, pointer) {
    if (M.HEAPU8) {
      return (M.HEAPU8[pointer]
        | (M.HEAPU8[pointer + 1] << 8)
        | (M.HEAPU8[pointer + 2] << 16)
        | (M.HEAPU8[pointer + 3] << 24)) | 0;
    }
    return M.getValue(pointer, 'i32') | 0;
  }
  function i64(M, pointer) { return BigInt(M.getValue(pointer, 'i64')); }
  function u64FromI64(M, pointer) { return BigInt.asUintN(64, i64(M, pointer)); }

  function copyBytes(M, pointer, length) {
    if (M.HEAPU8) return M.HEAPU8.slice(pointer, pointer + length);
    const out = new Uint8Array(length);
    for (let index = 0; index < length; index++) {
      out[index] = M.getValue(pointer + index, 'i8') & 0xff;
    }
    return out;
  }

  function getHandleStringCache(M, handle, functionName) {
    let byHandle = moduleNameCaches.get(M);
    if (!byHandle) {
      byHandle = new Map();
      moduleNameCaches.set(M, byHandle);
    }
    let handleCache = byHandle.get(handle);
    if (!handleCache) {
      handleCache = Object.create(null);
      byHandle.set(handle, handleCache);
    }
    let fnCache = handleCache[functionName];
    if (!fnCache) {
      fnCache = new Map();
      handleCache[functionName] = fnCache;
    }
    return fnCache;
  }

  function capstoneString(M, functionName, handle, id) {
    if (!id) return null;
    const cache = M && typeof M === 'object' ? getHandleStringCache(M, handle, functionName) : null;
    if (cache && cache.has(id)) return cache.get(id);
    try {
      const value = M.ccall(functionName, 'string', ['number','number'], [handle, id]);
      const normalized = value ? String(value).toLowerCase() : null;
      if (cache && cache.size < MAX_NAME_CACHE_ENTRIES) cache.set(id, normalized);
      return normalized;
    } catch { return null; }
  }

  function memoryIndexName(M, handle, id) {
    const name = capstoneString(M, 'cs_reg_name', handle, id);
    // Capstone uses EIZ/RIZ as sentinels for the SIB index=4 encoding. They are
    // not architectural registers and must not cross the structured decoder
    // boundary as an operand dependency.
    return name === 'eiz' || name === 'riz' ? null : name;
  }

  function accessName(M, value) {
    const read = Number(M.AC_READ ?? 1);
    const write = Number(M.AC_WRITE ?? 2);
    if ((value & read) && (value & write)) return 'read-write';
    if (value & read) return 'read';
    if (value & write) return 'write';
    return 'unknown';
  }

  function rawRexByte(rawBytes) {
    let cursor = 0;
    while (cursor < rawBytes.length && LEGACY_PREFIX_LUT[rawBytes[cursor]] === 1) cursor++;
    if (cursor < rawBytes.length && rawBytes[cursor] >= 0x40 && rawBytes[cursor] <= 0x4f) {
      return rawBytes[cursor];
    }
    return null;
  }

  function vectorPrefixInfo(rawBytes) {
    let cursor = 0;
    let hasForbiddenLegacy = false;
    while (cursor < rawBytes.length && LEGACY_PREFIX_LUT[rawBytes[cursor]] === 1) {
      const byte = rawBytes[cursor];
      if (byte === 0x66 || byte === 0xf2 || byte === 0xf3 || byte === 0xf0) hasForbiddenLegacy = true;
      cursor++;
    }
    let hasRex = false;
    if (cursor < rawBytes.length && rawBytes[cursor] >= 0x40 && rawBytes[cursor] <= 0x4f) {
      hasRex = true;
      cursor++;
    }
    const lead = rawBytes[cursor];
    const width = lead === 0xc5 ? 2 : lead === 0xc4 ? 3 : lead === 0x62 ? 4 : 0;
    if (!width || cursor + width > rawBytes.length) {
      return { prefix:null, invalidCombinedPrefix:false };
    }
    // 66/F2/F3/F0 and REX cannot legally precede a VEX/XOP/EVEX escape prefix
    // (#UD per Intel SDM / AMD64 APM Vol.3); such a byte sequence is not a
    // vector-prefixed instruction and must not produce vector prefix metadata
    // or a complete non-vector instruction.
    if (hasForbiddenLegacy || hasRex) {
      return { prefix:null, invalidCombinedPrefix:true };
    }
    return {
      prefix:Object.freeze({
        kind:lead === 0xc5 ? 'vex2' : lead === 0xc4 ? 'vex3' : 'evex',
        bytes:rawBytes.slice(cursor, cursor + width),
        offset:cursor,
        fieldsVerified:false,
      }),
      invalidCombinedPrefix:false,
    };
  }

  function conditionCode(opcodeName) {
    const name = String(opcodeName || '').toLowerCase();
    for (const prefix of ['cmov','set','j']) {
      if (!name.startsWith(prefix) || name === 'jmp') continue;
      const suffix = name.slice(prefix.length);
      if (CONDITION_CODES.has(suffix) || (prefix === 'j' && J_ONLY_CONDITION_CODES.has(suffix))) {
        return suffix;
      }
      return null;
    }
    return null;
  }

  function implicitRegisters(M, handle, detail, offset, countOffset, capacity) {
    const count = Math.min(capacity, u8(M, detail + countOffset));
    const names = [];
    const codes = [];
    for (let index = 0; index < count; index++) {
      const id = u16(M, detail + offset + index * 2);
      const name = capstoneString(M, 'cs_reg_name', handle, id);
      if (name) { names.push(name); codes.push(id); }
    }
    return Object.freeze({ names:Object.freeze(names), codes:Object.freeze(codes) });
  }

  function groups(M, handle, detail) {
    const count = Math.min(8, u8(M, detail + 91));
    const result = [];
    for (let index = 0; index < count; index++) {
      const id = u8(M, detail + 83 + index);
      const name = capstoneString(M, 'cs_group_name', handle, id);
      result.push(Object.freeze({ id, name }));
    }
    return result;
  }

  function operand(M, handle, pointer, index) {
    const typeCode = u32(M, pointer);
    const rawSize = u8(M, pointer + 32);
    const widthBits = rawSize > 0 ? rawSize * 8 : null;
    const access = accessName(M, u8(M, pointer + 33));
    const common = { index, widthBits, access, typeCode };
    if (typeCode === Number(M.X86_OP_REG ?? 1)) {
      const registerCode = u32(M, pointer + 8);
      return Object.freeze({
        ...common,
        type:'register',
        registerId:capstoneString(M, 'cs_reg_name', handle, registerCode),
        registerCode,
      });
    }
    if (typeCode === Number(M.X86_OP_IMM ?? 2)) {
      return Object.freeze({ ...common, type:'immediate', value:i64(M, pointer + 8) });
    }
    if (typeCode === Number(M.X86_OP_MEM ?? 3)) {
      const segmentCode = u32(M, pointer + 8);
      const baseCode = u32(M, pointer + 12);
      const indexCode = u32(M, pointer + 16);
      return Object.freeze({
        ...common,
        type:'memory',
        memory:Object.freeze({
          segment:capstoneString(M, 'cs_reg_name', handle, segmentCode),
          segmentCode,
          base:capstoneString(M, 'cs_reg_name', handle, baseCode),
          baseCode,
          index:memoryIndexName(M, handle, indexCode),
          indexCode,
          scale:i32(M, pointer + 20),
          displacement:i64(M, pointer + 24),
        }),
      });
    }
    return Object.freeze({ ...common, type:'invalid' });
  }

  function verifyVersion(M) {
    let major = 0;
    let minor = 0;
    try {
      major = M._malloc(4);
      minor = M._malloc(4);
      if (!major || !minor) {
        throw new Error('x86-capstone-version-alloc-failed');
      }
      M.ccall('cs_version', 'number', ['pointer','pointer'], [major, minor]);
      const actualMajor = M.getValue(major, 'i32');
      const actualMinor = M.getValue(minor, 'i32');
      if (actualMajor !== ABI.capstoneMajor || actualMinor !== ABI.capstoneMinor) {
        throw new Error(`x86-capstone-detail-abi-version-mismatch:${actualMajor}.${actualMinor}`);
      }
      return Object.freeze({ major:actualMajor, minor:actualMinor });
    } finally {
      if (major) M._free(major);
      if (minor) M._free(minor);
    }
  }

  function parseInstruction(M, handle, instructionPointer, options = {}) {
    const size = u16(M, instructionPointer + 16);
    if (size < 1 || size > 15) throw new Error(`x86-decoder-invalid-instruction-length:${size}`);
    const address = u64FromI64(M, instructionPointer + 8);
    const expected = BigInt.asUintN(64, BigInt(options.address));
    if (address !== expected) throw new Error(`x86-decoder-address-mismatch:${address}:${expected}`);
    const rawBytes = copyBytes(M, instructionPointer + ABI.instructionBytes, size);
    const opcodeId = u32(M, instructionPointer);
    const opcodeName = capstoneString(M, 'cs_insn_name', handle, opcodeId);
    const mnemonic = M.UTF8ToString(instructionPointer + 42);
    const opStr = M.UTF8ToString(instructionPointer + 74);
    const detailPointer = u32(M, instructionPointer + ABI.instructionDetailPointer);
    const base = {
      address,
      size,
      length:size,
      mnemonic,
      opStr,
      rawBytes,
      origin:options.origin ?? null,
      architecture:'x86_64',
      mode:String(options.mode || 'long-64'),
      decoderContractVersion:'x86-64-decoded-instruction/v1',
      decoderSemanticVersion:'capstone-5-x86-structured-v2',
      instructionCode:opcodeId,
      opcodeId,
      instructionFamily:opcodeName || mnemonic,
      opcodeName:opcodeName || null,
    };
    if (!opcodeId || !detailPointer) {
      return Object.freeze({
        ...base,
        detailAvailable:false,
        detailStatus:opcodeId ? 'unavailable' : 'skipdata',
        detail:Object.freeze({ unavailableFacts:Object.freeze(['all-structured-x86-detail']) }),
      });
    }

    const x86 = detailPointer + ABI.x86Detail;
    const operandCount = Math.min(8, u8(M, x86 + ABI.operandCount));
    const operands = [];
    for (let index = 0; index < operandCount; index++) {
      operands.push(operand(M, handle, x86 + ABI.operands + index * ABI.operandStride, index));
    }
    const p0 = u8(M, x86);
    const p1 = u8(M, x86 + 1);
    const p2 = u8(M, x86 + 2);
    const p3 = u8(M, x86 + 3);
    const legacyCount = (p0 !== 0 ? 1 : 0) + (p1 !== 0 ? 1 : 0) + (p2 !== 0 ? 1 : 0) + (p3 !== 0 ? 1 : 0);
    const legacyPrefixes = new Uint8Array(legacyCount);
    if (legacyCount > 0) {
      let pos = 0;
      if (p0 !== 0) legacyPrefixes[pos++] = p0;
      if (p1 !== 0) legacyPrefixes[pos++] = p1;
      if (p2 !== 0) legacyPrefixes[pos++] = p2;
      if (p3 !== 0) legacyPrefixes[pos] = p3;
    }
    const opcodeBytes = copyBytes(M, x86 + 4, 4);
    const encoding = x86 + ABI.encoding;
    const implicitReads = implicitRegisters(M, handle, detailPointer, 0, 40, 20);
    const implicitWrites = implicitRegisters(M, handle, detailPointer, 42, 82, 20);
    const groupList = groups(M, handle, detailPointer);
    const isFpuGroup = groupList.some((group) => String(group?.name || '').toLowerCase() === 'fpu');
    const normalizedFamily = String(opcodeName || mnemonic || '').toLowerCase();
    const usesRflags = normalizedFamily.startsWith('fcmov') || RFLAGS_X87_FAMILIES.has(normalizedFamily);
    // Retain #6910's producer-side union discriminator. Capstone omits the
    // FPU group for some stack-register forms (e.g. FSTP ST(0)). FEMMS is the
    // non-x87 3DNow! exception to the decoded f* namespace (#6133).
    const isX87Mnemonic = (normalizedFamily.startsWith('f') && normalizedFamily !== 'femms')
      || normalizedFamily === 'wait';
    const flagsKind = (isFpuGroup || isX87Mnemonic) && !usesRflags ? 'fpu-flags' : 'eflags';
    const { prefix:vecPrefix, invalidCombinedPrefix } = vectorPrefixInfo(rawBytes);
    const reportedRex = u8(M, x86 + 8) || null;
    const rex = reportedRex && rawRexByte(rawBytes) != null ? reportedRex : null;
    const detail = Object.freeze({
      abiContractVersion:ABI.contractVersion,
      prefixes:Object.freeze({ legacy:legacyPrefixes, rex, vector:vecPrefix }),
      opcodeBytes,
      addressSizeBits:u8(M, x86 + 9) * 8,
      modrm:u8(M, x86 + 10),
      sib:u8(M, x86 + 11),
      displacement:i64(M, x86 + 16),
      sibIndex:memoryIndexName(M, handle, u32(M, x86 + 24)),
      sibScale:i32(M, x86 + 28),
      sibBase:capstoneString(M, 'cs_reg_name', handle, u32(M, x86 + 32)),
      eflags:i64(M, x86 + 56),
      flagsKind,
      operandCount,
      operands:Object.freeze(operands),
      implicitReads:implicitReads.names,
      implicitReadCodes:implicitReads.codes,
      implicitWrites:implicitWrites.names,
      implicitWriteCodes:implicitWrites.codes,
      groups:Object.freeze(groupList),
      conditionCode:conditionCode(opcodeName),
      encodingOffsets:Object.freeze({
        modrmOffset:u8(M, encoding),
        displacementOffset:u8(M, encoding + 1),
        displacementSize:u8(M, encoding + 2),
        immediateOffset:u8(M, encoding + 3),
        immediateSize:u8(M, encoding + 4),
      }),
      unavailableFacts:invalidCombinedPrefix
        ? INVALID_VECTOR_PREFIX_UNAVAILABLE_FACTS
        : (vecPrefix?.fieldsVerified === false ? VEX_EVEX_UNAVAILABLE_FACTS : EMPTY_UNAVAILABLE_FACTS),
    });
    return Object.freeze({
      ...base,
      detailAvailable:!invalidCombinedPrefix,
      detailStatus:invalidCombinedPrefix ? 'malformed' : 'complete',
      detail,
    });
  }

  const adapter = Object.freeze({ ABI, verifyVersion, parseInstruction });
  Object.defineProperty(root, 'HexX86CapstoneStructured', {
    value:adapter,
    enumerable:true,
    configurable:false,
    writable:false,
  });
})(globalThis);
