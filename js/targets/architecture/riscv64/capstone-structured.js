(function installHexRiscv64CapstoneStructured(root) {
  'use strict';

  /**
   * Deployed-Capstone binding for RISC-V64.
   *
   * Capstone is the canonical decode provider: it owns instruction boundaries
   * and lengths, which matters because the "C" standard extension makes the
   * stream variable-width. Its RISC-V printer, however, normalises encodings to
   * assembler pseudo-instructions and drops architectural fields (`jal ra, off`
   * and `jal zero, off` both print with one operand). So this bridge exports the
   * decoder-proven boundary, the raw instruction bytes, and Capstone's own
   * structured operands, and the exact architectural fields are recovered from
   * the raw word by js/targets/architecture/riscv64/instruction-word.js.
   *
   * The Capstone operands are retained precisely so that
   * tests/phase6/decoder/** can cross-check the two independent decodings.
   */
  const ABI = Object.freeze({
    contractVersion: 'capstone-5-wasm32-riscv64-detail/v1',
    capstoneMajor: 5,
    capstoneMinor: 0,
    instructionSize: 240,
    instructionBytes: 18,
    mnemonic: 42,
    opStr: 74,
    size: 16,
    instructionDetailPointer: 236,
    // cs_detail's architecture union starts here on this wasm32 build; the same
    // offset is used by the proven x86 bridge and is asserted by the tests.
    riscvDetail: 96,
    operandCount: 1,
    operands: 8,
    operandStride: 24,
  });

  const OPERAND_INVALID = 0;
  const OPERAND_REG = 1;
  const OPERAND_IMM = 2;
  const OPERAND_MEM = 3;
  const DECODE_MODES = new Set(['rv64im', 'rv64imc']);
  const MAX_REG_CACHE_ENTRIES = 4096;
  const moduleRegCaches = new WeakMap();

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

  function requiredString(value, code) {
    if (typeof value !== 'string') throw new TypeError(code);
    const text = value.trim();
    if (!text) throw new TypeError(code);
    return text;
  }

  function decodeMode(value) {
    if (value == null) return 'rv64imc';
    const mode = requiredString(value, 'riscv64-decoder-invalid-mode');
    if (!DECODE_MODES.has(mode)) throw new TypeError('riscv64-decoder-unsupported-mode');
    return mode;
  }

  function optionalIdentity(value, code) {
    return value == null ? null : requiredString(value, code);
  }

  function optionalInstructionAlignment(value) {
    if (value == null) return null;
    if (typeof value !== 'number' || !Number.isSafeInteger(value)) {
      throw new TypeError('riscv64-decoder-invalid-instruction-alignment');
    }
    return value;
  }

  function getHandleRegCache(M, handle) {
    let byHandle = moduleRegCaches.get(M);
    if (!byHandle) {
      byHandle = new Map();
      moduleRegCaches.set(M, byHandle);
    }
    let regCache = byHandle.get(handle);
    if (!regCache) {
      regCache = new Map();
      byHandle.set(handle, regCache);
    }
    return regCache;
  }

  function registerName(M, handle, id) {
    if (!id) return null;
    const cache = M && typeof M === 'object' ? getHandleRegCache(M, handle) : null;
    if (cache && cache.has(id)) return cache.get(id);
    try {
      const value = M.ccall('cs_reg_name', 'string', ['number', 'number'], [handle, id]);
      const normalized = value ? String(value).toLowerCase() : null;
      if (cache && cache.size < MAX_REG_CACHE_ENTRIES) cache.set(id, normalized);
      return normalized;
    } catch { return null; }
  }

  function verifyVersion(M) {
    let major = 0;
    let minor = 0;
    try {
      major = M._malloc(4);
      minor = M._malloc(4);
      if (!major || !minor) {
        throw new Error('riscv64-capstone-version-alloc-failed');
      }
      M.ccall('cs_version', 'number', ['pointer', 'pointer'], [major, minor]);
      const actualMajor = M.getValue(major, 'i32');
      const actualMinor = M.getValue(minor, 'i32');
      if (actualMajor !== ABI.capstoneMajor || actualMinor !== ABI.capstoneMinor) {
        throw new Error(`riscv64-capstone-detail-abi-version-mismatch:${actualMajor}.${actualMinor}`);
      }
      return Object.freeze({ major: actualMajor, minor: actualMinor });
    } finally {
      if (major) M._free(major);
      if (minor) M._free(minor);
    }
  }

  function capstoneOperands(M, handle, instructionPointer) {
    const detailPointer = u32(M, instructionPointer + ABI.instructionDetailPointer);
    if (!detailPointer) return null;
    const riscv = detailPointer + ABI.riscvDetail;
    const count = Math.min(8, u8(M, riscv + ABI.operandCount));
    const operands = [];
    for (let index = 0; index < count; index += 1) {
      const pointer = riscv + ABI.operands + index * ABI.operandStride;
      const type = u32(M, pointer);
      if (type === OPERAND_REG) {
        operands.push(Object.freeze({ index, type: 'register', registerId: registerName(M, handle, u32(M, pointer + 8)) }));
      } else if (type === OPERAND_IMM) {
        operands.push(Object.freeze({ index, type: 'immediate', value: i64(M, pointer + 8) }));
      } else if (type === OPERAND_MEM) {
        operands.push(Object.freeze({
          index,
          type: 'memory',
          base: registerName(M, handle, u32(M, pointer + 8)),
          displacement: i64(M, pointer + 16),
        }));
      } else if (type !== OPERAND_INVALID) {
        operands.push(Object.freeze({ index, type: 'unknown', typeCode: type }));
      }
    }
    return Object.freeze(operands);
  }

  function parseInstruction(M, handle, instructionPointer, options = {}) {
    const size = u16(M, instructionPointer + ABI.size);
    if (size !== 2 && size !== 4) throw new Error(`riscv64-decoder-invalid-instruction-length:${size}`);
    const address = u64FromI64(M, instructionPointer + 8);
    const expected = BigInt.asUintN(64, BigInt(options.address));
    if (address !== expected) throw new Error(`riscv64-decoder-address-mismatch:${address}:${expected}`);
    const rawBytes = copyBytes(M, instructionPointer + ABI.instructionBytes, size);
    const mode = decodeMode(options.mode);
    if (mode === 'rv64im' && size === 2) {
      throw new TypeError('riscv64-decoder-compressed-disabled');
    }
    const isaIdentity = optionalIdentity(options.isaIdentity, 'riscv64-decoder-invalid-isa-identity');
    const isaEvidence = optionalIdentity(options.isaEvidence, 'riscv64-decoder-invalid-isa-evidence');
    const instructionAlignment = optionalInstructionAlignment(options.instructionAlignment);
    if (instructionAlignment != null) {
      if (instructionAlignment !== 2 && instructionAlignment !== 4) {
        throw new TypeError('riscv64-decoder-invalid-instruction-alignment');
      }
      if ((mode === 'rv64im' && instructionAlignment !== 4)
          || (mode === 'rv64imc' && instructionAlignment !== 2)) {
        throw new TypeError('riscv64-decoder-mode-alignment-mismatch');
      }
    }
    if (options.mode != null || options.instructionAlignment != null || options.structured) {
      const requiredAlignment = mode === 'rv64im' ? 4n : 2n;
      if (address % requiredAlignment !== 0n) {
        throw new TypeError('riscv64-decoder-unaligned-address');
      }
    }
    // Producer mirror of the canonical #5999 correlation: the declared C
    // capability must agree with the decode mode before it is published.
    let compressedInstructions = null;
    if (options.compressedInstructions != null) {
      if (typeof options.compressedInstructions !== 'boolean') {
        throw new TypeError('riscv64-decoder-invalid-compressed-instructions');
      }
      if (options.compressedInstructions !== (mode === 'rv64imc')) {
        throw new TypeError('riscv64-decoder-compressed-capability-conflict');
      }
      compressedInstructions = options.compressedInstructions;
    }
    return Object.freeze({
      address,
      size,
      length: size,
      rawBytes,
      mnemonic: M.UTF8ToString(instructionPointer + ABI.mnemonic),
      opStr: M.UTF8ToString(instructionPointer + ABI.opStr),
      architecture: 'riscv64',
      mode,
      ...(isaIdentity == null ? {} : { isaIdentity }),
      ...(isaEvidence == null ? {} : { isaEvidence }),
      ...(instructionAlignment == null ? {} : { instructionAlignment }),
      ...(compressedInstructions == null ? {} : { compressedInstructions }),
      decoderSemanticVersion: 'capstone-5-riscv64-word-exact-v1',
      capstoneInstructionId: u32(M, instructionPointer),
      capstoneOperands: capstoneOperands(M, handle, instructionPointer),
      abiContractVersion: ABI.contractVersion,
    });
  }

  root.HexRiscv64CapstoneStructured = Object.freeze({ ABI, verifyVersion, parseInstruction });
})(globalThis);
