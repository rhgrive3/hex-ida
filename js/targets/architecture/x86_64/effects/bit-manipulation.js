import { createMemoryAccess } from '../../../../semantics/effects/index.js';
import { createX86EffectContext, x86MemoryFaults, x86RegisterOperand } from './common.js';
import { x86EffectiveAddressExpression, materializeX86Address } from './addressing.js';
import { liftX86BitScanEffects } from './bit-scan.js';
import { emitX86UndefinedFlags } from './flags.js';

const DECODER_SEMANTIC = 'capstone-5-x86-structured-v2';
const CAPSTONE_ABI = 'capstone-5-wasm32-x86-detail/v1';
const VALID_WIDTHS = new Set([16, 32, 64]);
const LEGACY_PREFIXES = new Set([0x26, 0x2e, 0x36, 0x3e, 0x64, 0x65, 0x66, 0x67, 0xf0, 0xf2, 0xf3]);

const BIT_MANIP_NAMES = new Set([
  'adcx', 'adox', 'bsf', 'bsr', 'bswap', 'bt', 'btc', 'btr', 'bts', 'crc32', 'lzcnt', 'popcnt', 'tzcnt',
  'andn', 'bextr', 'blsi', 'blsmsk', 'blsr', 'bzhi', 'mulx', 'pdep', 'pext', 'rorx', 'sarx', 'shlx', 'shrx',
  'blcfill', 'blci', 'blcic', 'blcmsk', 'blcs', 'blsfill', 'blsic', 't1mskc', 'tzmsk',
  'movbe', 'rcl', 'rcr', 'shld', 'shrd',
  'enter', 'leave', 'xlatb', 'xlat',
]);

const MEMORY_BIT_STRING_NAMES = new Set(['bt', 'btc', 'btr', 'bts']);
const DOUBLE_SHIFT_NAMES = new Set(['shld', 'shrd']);
const ZERO_COUNT_NAMES = new Set(['lzcnt', 'tzcnt']);
const PROVEN_GENERIC_BIT_MANIPULATION_FAMILIES = new Set([]);

function hasLock(instruction) {
  return [...(instruction?.detail?.prefixes?.legacy || [])].includes(0xf0);
}

function isTrustedDecoded(instruction) {
  return instruction?.mode === 'long-64'
    && instruction?.detailAvailable === true
    && instruction?.detailStatus === 'complete'
    && instruction?.decoderSemanticVersion === DECODER_SEMANTIC
    && instruction?.detail?.abiContractVersion === CAPSTONE_ABI
    && instruction?.rawBytes instanceof Uint8Array
    && instruction.rawBytes.length === instruction.length
    && Array.isArray(instruction?.detail?.operands)
    && instruction?.detail?.prefixes?.vector == null;
}

function stripPrefixes(bytes) {
  let offset = 0;
  const legacy = [];
  let rex = null;
  while (offset < bytes.length) {
    const byte = bytes[offset];
    if (LEGACY_PREFIXES.has(byte)) {
      legacy.push(byte);
      rex = null;
      offset += 1;
      continue;
    }
    if (byte >= 0x40 && byte <= 0x4f) {
      rex = byte;
      offset += 1;
      continue;
    }
    break;
  }
  return { legacy, rex, body: bytes.subarray(offset) };
}

function readSourceOperand(ctx, operand, width, faults, family) {
  if (operand?.type === 'register') {
    return ctx.readRegister(operand);
  }
  if (operand?.type === 'memory') {
    const address = materializeX86Address(ctx, operand);
    if (address == null) return null;
    faults.push(...x86MemoryFaults('read', width));
    return ctx.readMemory(address, width, { metadata: { operation: family, sourceForm: 'memory' } });
  }
  return null;
}

function liftPopcnt(ctx) {
  const [destination, sourceOperand] = ctx.operands;
  const width = Number(destination?.widthBits);
  if (ctx.operands.length !== 2 || destination?.type !== 'register' || !VALID_WIDTHS.has(width)) return null;
  if (!['register', 'memory'].includes(sourceOperand?.type) || Number(sourceOperand.widthBits) !== width) return null;
  const { legacy, body } = stripPrefixes(ctx.instruction.rawBytes);
  const lastRep = [...legacy].reverse().find((b) => b === 0xf2 || b === 0xf3);
  if (lastRep !== 0xf3 || body.length < 3 || body[0] !== 0x0f || body[1] !== 0xb8) return null;

  const faults = [];
  const source = readSourceOperand(ctx, sourceOperand, width, faults, 'popcnt');
  if (!source) return null;

  const [count] = ctx.intrinsic('x86.integer.popcnt', [source], [width], {
    determinism: 'input-dependent',
    symbolicDetail: 'summary-only',
    metadata: { operation: 'popcnt', widthBits: width, exactArchitecturalSummary: true },
  });
  ctx.writeRegister(destination, count);

  const zf = ctx.valueOp('is-zero', [source], 1, { widthBits: width, semantic: 'popcnt-source-zero' });
  ctx.writeFlag('ZF', zf, { operation: 'popcnt', widthBits: width, definedness: 'defined', semanticRule: 'source == 0' });
  for (const flag of ['CF', 'OF', 'SF', 'AF', 'PF']) {
    ctx.writeFlag(flag, ctx.constant(1, 0n), { operation: 'popcnt', widthBits: width, definedness: 'fixed', fixedValue: 0 });
  }

  return ctx.finish({
    family: 'integer',
    possibleFaults: faults,
    metadata: {
      operation: 'popcnt',
      sourceForm: sourceOperand.type,
      operandWidthBits: width,
      encodingValidated: true,
      exactArchitecturalSummary: true,
    },
  });
}

function liftZeroCount(ctx, family) {
  const [destination, sourceOperand] = ctx.operands;
  const width = Number(destination?.widthBits);
  if (ctx.operands.length !== 2 || destination?.type !== 'register' || !VALID_WIDTHS.has(width)) return null;
  if (!['register', 'memory'].includes(sourceOperand?.type) || Number(sourceOperand.widthBits) !== width) return null;
  const expectedOpcode = family === 'lzcnt' ? 0xbd : 0xbc;
  const { legacy, body } = stripPrefixes(ctx.instruction.rawBytes);
  const lastRep = [...legacy].reverse().find((b) => b === 0xf2 || b === 0xf3);
  if (lastRep !== 0xf3 || body.length < 3 || body[0] !== 0x0f || body[1] !== expectedOpcode) return null;

  const faults = [];
  const source = readSourceOperand(ctx, sourceOperand, width, faults, family);
  if (!source) return null;

  const [result] = ctx.intrinsic(`x86.integer.${family}`, [source], [width], {
    determinism: 'input-dependent',
    symbolicDetail: 'summary-only',
    metadata: { operation: family, widthBits: width, exactArchitecturalSummary: true },
  });
  ctx.writeRegister(destination, result);

  const zf = ctx.valueOp('is-zero', [result], 1, { widthBits: width, semantic: `${family}-destination-zero` });
  const cf = ctx.valueOp('is-zero', [source], 1, { widthBits: width, semantic: `${family}-source-zero` });
  ctx.writeFlag('ZF', zf, { operation: family, widthBits: width, definedness: 'defined', semanticRule: 'destination == 0' });
  ctx.writeFlag('CF', cf, { operation: family, widthBits: width, definedness: 'defined', semanticRule: 'source == 0' });
  emitX86UndefinedFlags(ctx, ['OF', 'SF', 'AF', 'PF'], family, width, {
    semanticRule: `architecturally-undefined-after-${family}`,
  });

  return ctx.finish({
    family: 'integer',
    possibleFaults: faults,
    metadata: {
      operation: family,
      sourceForm: sourceOperand.type,
      operandWidthBits: width,
      encodingValidated: true,
      exactArchitecturalSummary: true,
    },
  });
}

const BIT_TEST_REG_OPCODES = Object.freeze({ bt: 0xa3, bts: 0xab, btr: 0xb3, btc: 0xbb });
const BIT_TEST_IMM_REG_FIELDS = Object.freeze({ bt: 4, bts: 5, btr: 6, btc: 7 });

function liftRegisterBitTest(ctx, family) {
  const [baseOperand, indexOperand] = ctx.operands;
  const width = Number(baseOperand?.widthBits);
  if (ctx.operands.length !== 2 || baseOperand?.type !== 'register' || !VALID_WIDTHS.has(width)) return null;
  if (indexOperand?.type !== 'register' && indexOperand?.type !== 'immediate') return null;
  if (indexOperand.type === 'register' && Number(indexOperand.widthBits) !== width) return null;

  const { body } = stripPrefixes(ctx.instruction.rawBytes);
  if (body.length < 3 || body[0] !== 0x0f) return null;
  const isRegForm = indexOperand.type === 'register' && body[1] === BIT_TEST_REG_OPCODES[family];
  const isImmForm = indexOperand.type === 'immediate' && body[1] === 0xba && ((body[2] >>> 3) & 7) === BIT_TEST_IMM_REG_FIELDS[family];
  if (!isRegForm && !isImmForm) return null;

  const baseValue = ctx.readRegister(baseOperand);
  const indexValue = indexOperand.type === 'register'
    ? ctx.readRegister(indexOperand)
    : ctx.constant(8, indexOperand.value);
  if (!baseValue || !indexValue) return null;

  if (family === 'bt') {
    const [cf] = ctx.intrinsic('x86.integer.bt', [baseValue, indexValue], [1], {
      determinism: 'input-dependent',
      symbolicDetail: 'summary-only',
      metadata: { operation: 'bt', widthBits: width, exactArchitecturalSummary: true },
    });
    ctx.writeFlag('CF', cf, { operation: 'bt', widthBits: width, definedness: 'defined', semanticRule: 'selected-bit' });
  } else {
    const [updatedBase, cf] = ctx.intrinsic(`x86.integer.${family}`, [baseValue, indexValue], [width, 1], {
      determinism: 'input-dependent',
      symbolicDetail: 'summary-only',
      metadata: { operation: family, widthBits: width, exactArchitecturalSummary: true },
    });
    ctx.writeRegister(baseOperand, updatedBase);
    ctx.writeFlag('CF', cf, { operation: family, widthBits: width, definedness: 'defined', semanticRule: 'selected-bit-before-update' });
  }

  emitX86UndefinedFlags(ctx, ['OF', 'SF', 'AF', 'PF'], family, width, {
    semanticRule: `architecturally-undefined-after-${family}`,
  });

  return ctx.finish({
    family: 'integer',
    metadata: {
      operation: family,
      operandWidthBits: width,
      indexForm: indexOperand.type,
      zfPreserved: true,
      encodingValidated: true,
      exactArchitecturalSummary: true,
    },
  });
}

function liftDoubleShift(ctx, family) {
  const [destOperand, srcOperand, countOperand] = ctx.operands;
  const width = Number(destOperand?.widthBits);
  if (ctx.operands.length !== 3 || !['register', 'memory'].includes(destOperand?.type) || !VALID_WIDTHS.has(width)) return null;
  if (srcOperand?.type !== 'register' || Number(srcOperand.widthBits) !== width) return null;
  const isImmCount = countOperand?.type === 'immediate';
  const isClCount = countOperand?.type === 'register' && countOperand.register?.id === 'cl';
  if (!isImmCount && !isClCount) return null;

  const { body } = stripPrefixes(ctx.instruction.rawBytes);
  const expectedOpcode = family === 'shld' ? (isImmCount ? 0xa4 : 0xa5) : (isImmCount ? 0xac : 0xad);
  if (body.length < 3 || body[0] !== 0x0f || body[1] !== expectedOpcode) return null;

  const faults = [];
  let destAddress = null;
  let destValue = null;
  if (destOperand.type === 'register') {
    destValue = ctx.readRegister(destOperand);
  } else {
    destAddress = materializeX86Address(ctx, destOperand);
    if (destAddress == null) return null;
    destValue = ctx.readMemory(destAddress, width, { metadata: { operation: family, destinationForm: 'memory' } });
    faults.push(...x86MemoryFaults('read', width));
    faults.push(...x86MemoryFaults('write', width));
  }
  const srcValue = ctx.readRegister(srcOperand);
  if (!destValue || !srcValue) return null;

  const countMask = width === 64 ? 0x3fn : 0x1fn;
  if (isImmCount) {
    const rawCount = BigInt(countOperand.value) & 0xffn;
    const effectiveCount = Number(rawCount & countMask);
    if (effectiveCount === 0) {
      // Flags are unchanged, but a 32-bit register destination is still
      // written: the upper half of the 64-bit register is zeroed.
      if (destOperand.type === 'register' && width === 32) ctx.writeRegister(destOperand, destValue);
      return ctx.finish({
        family: destOperand.type === 'memory' ? 'memory' : 'integer',
        possibleFaults: faults,
        metadata: {
          operation: family,
          operandWidthBits: width,
          effectiveCount: 0,
          flagsModified: false,
          encodingValidated: true,
          exactArchitecturalSummary: true,
        },
      });
    }

    const countVal = ctx.constant(8, BigInt(effectiveCount));
    const [result, cf, pf, zf, sf] = ctx.intrinsic(`x86.integer.${family}`, [destValue, srcValue, countVal], [width, 1, 1, 1, 1], {
      determinism: effectiveCount >= width ? 'nondeterministic' : 'input-dependent',
      symbolicDetail: 'summary-only',
      metadata: { operation: family, widthBits: width, effectiveCount, exactArchitecturalSummary: true },
    });

    if (destOperand.type === 'register') {
      ctx.writeRegister(destOperand, result);
    } else {
      ctx.writeMemory(destAddress, width, result, { metadata: { operation: family, destinationForm: 'memory' } });
    }

    if (effectiveCount >= width) {
      // Intel SDM Vol. 2B SHLD/SHRD: when count >= operand size (possible for 16-bit operands with count 16..31),
      // the destination and all affected flags (CF, OF, SF, ZF, PF, AF) are undefined.
      emitX86UndefinedFlags(ctx, ['CF', 'OF', 'SF', 'ZF', 'PF', 'AF'], family, width, { effectiveCount, reason: 'count-at-least-operand-width' });
    } else {
      ctx.writeFlag('CF', cf, { operation: family, widthBits: width, definedness: 'defined', effectiveCount });
      ctx.writeFlag('PF', pf, { operation: family, widthBits: width, definedness: 'defined', effectiveCount });
      ctx.writeFlag('ZF', zf, { operation: family, widthBits: width, definedness: 'defined', effectiveCount });
      ctx.writeFlag('SF', sf, { operation: family, widthBits: width, definedness: 'defined', effectiveCount });
      emitX86UndefinedFlags(ctx, ['AF'], family, width, { effectiveCount });
      if (effectiveCount === 1) {
        const [of] = ctx.intrinsic(`x86.flags.${family}-of`, [destValue, result], [1], {
          determinism: 'input-dependent',
          symbolicDetail: 'summary-only',
          metadata: { operation: family, widthBits: width, effectiveCount: 1, semanticRule: 'sign-change-on-1-bit-shift', exactArchitecturalSummary: true },
        });
        ctx.writeFlag('OF', of, { operation: family, widthBits: width, definedness: 'defined', effectiveCount: 1 });
      } else {
        emitX86UndefinedFlags(ctx, ['OF'], family, width, { effectiveCount });
      }
    }

    return ctx.finish({
      family: destOperand.type === 'memory' ? 'memory' : 'integer',
      possibleFaults: faults,
      metadata: {
        operation: family,
        operandWidthBits: width,
        effectiveCount,
        encodingValidated: true,
        exactArchitecturalSummary: true,
      },
    });
  }

  // Dynamic count in CL: flags and destination are count-dependent (unchanged when effectiveCount == 0).
  const clValue = ctx.readRegister(countOperand);
  if (!clValue) return null;
  const effectiveCount = ctx.valueOp('and', [clValue, ctx.constant(8, countMask)], 8, { semantic: 'x86-double-shift-count-mask', widthBits: width });
  const oldCF = ctx.readFlag('CF');
  const oldPF = ctx.readFlag('PF');
  const oldZF = ctx.readFlag('ZF');
  const oldSF = ctx.readFlag('SF');
  const oldAF = ctx.readFlag('AF');
  const oldOF = ctx.readFlag('OF');

  const [result, cf, pf, zf, sf, af, of] = ctx.intrinsic(
    `x86.integer.${family}.dynamic`,
    [destValue, srcValue, effectiveCount, oldCF, oldPF, oldZF, oldSF, oldAF, oldOF],
    [width, 1, 1, 1, 1, 1, 1],
    {
      determinism: 'nondeterministic',
      symbolicDetail: 'summary-only',
      metadata: {
        operation: family,
        widthBits: width,
        countForm: 'cl',
        semanticRules: Object.freeze({
          zero: 'destination and flags unchanged',
          nonzero: 'CF/SF/ZF/PF updated; AF undefined; OF defined for count==1 else undefined',
        }),
        exactArchitecturalSummary: true,
      },
    },
  );

  if (destOperand.type === 'register') {
    ctx.writeRegister(destOperand, result);
  } else {
    ctx.writeMemory(destAddress, width, result, { metadata: { operation: family, destinationForm: 'memory' } });
  }

  for (const [flag, val] of [['CF', cf], ['PF', pf], ['ZF', zf], ['SF', sf], ['AF', af], ['OF', of]]) {
    ctx.writeFlag(flag, val, { operation: family, widthBits: width, definedness: 'count-dependent' });
  }

  return ctx.finish({
    family: destOperand.type === 'memory' ? 'memory' : 'integer',
    possibleFaults: faults,
    metadata: {
      operation: family,
      operandWidthBits: width,
      countForm: 'cl',
      encodingValidated: true,
      exactArchitecturalSummary: true,
    },
  });
}

export function liftX86BitManipulationEffects(instruction, context = {}) {
  const family = String(instruction?.instructionFamily || '').toLowerCase();
  if (!BIT_MANIP_NAMES.has(family)) return null;
  const ctx = createX86EffectContext(instruction, context);
  const operands = ctx.operands;
  const hasMemory = operands.some((op) => op?.type === 'memory');
  const faults = [];
  const inputs = [], registersRead = [], registersWritten = [], memoryReads = [], memoryWrites = [];

  // LOCK changes these operations into atomic read-modify-write transactions.
  // This generic intrinsic lane does not yet carry that ordering contract, so
  // consuming the instruction here would silently discard architectural
  // atomicity.  Keep ownership, but fail closed until the atomic lane models it.
  if (hasLock(ctx.instruction)) {
    return ctx.partial(
      hasMemory ? 'x86-lock-prefixed-family-not-modelled-in-bit-manipulation' : 'x86-lock-prefix-without-memory-operand',
      ['memory', 'registers', 'flags', 'other'],
      { metadata:{ family:'bit-manipulation', operation:family, lockPrefix:true, lockIgnored:false } },
    );
  }

  if (family === 'bsf' || family === 'bsr') return liftX86BitScanEffects(ctx);

  // Intel memory BT/BTC/BTR/BTS operands are bit strings: an out-of-element
  // bit index selects a different byte/word/dword/qword beyond the encoded
  // effective address.  A plain memory access at the encoded address is not an
  // exact summary, even without LOCK.  Preserve conservative ownership until
  // that index-derived address adjustment is represented explicitly.
  if (MEMORY_BIT_STRING_NAMES.has(family) && operands[0]?.type === 'memory') {
    const width = Number(operands[0].widthBits || 32);
    return ctx.partial('x86-memory-bit-string-address-adjustment-unmodelled', ['memory', 'registers', 'flags'], {
      possibleFaults:x86MemoryFaults(family === 'bt' ? 'read' : 'read-write', width),
      metadata:{ family:'bit-manipulation', operation:family, bitStringAddressing:true },
    });
  }

  if (isTrustedDecoded(ctx.instruction)) {
    if (family === 'popcnt') {
      const lifted = liftPopcnt(ctx);
      if (lifted) return lifted;
    } else if (ZERO_COUNT_NAMES.has(family)) {
      const lifted = liftZeroCount(ctx, family);
      if (lifted) return lifted;
    } else if (MEMORY_BIT_STRING_NAMES.has(family)) {
      const lifted = liftRegisterBitTest(ctx, family);
      if (lifted) return lifted;
    } else if (DOUBLE_SHIFT_NAMES.has(family)) {
      const lifted = liftDoubleShift(ctx, family);
      if (lifted) return lifted;
    }
  }

  if (!PROVEN_GENERIC_BIT_MANIPULATION_FAMILIES.has(family)) {
    return ctx.partial('x86-bit-manipulation-family-requires-dedicated-semantics', ['memory', 'registers', 'flags', 'other'], {
      metadata:{
        family:'bit-manipulation',
        operation:family,
        exactArchitecturalSummary:false,
        requiresDedicatedOperandRoles:true,
      },
    });
  }

  if (family === 'leave') {
    const rbp = x86RegisterOperand('rbp');
    const rsp = x86RegisterOperand('rsp');
    const rbpVal = ctx.readRegister(rbp);
    if (!rbpVal) return ctx.partial('x86-leave-rbp-unmodelled', ['registers']);
    ctx.writeRegister(rsp, rbpVal);
    const read = ctx.readMemory(rbpVal, 64, { metadata: { stackAccess: true, leavePop: true } });
    memoryReads.push(createMemoryAccess({ space: 'memory', addressExpr: rbpVal, widthBits: 64, endian: 'little' }));
    faults.push(...x86MemoryFaults('read', 64));
    const nextRsp = ctx.valueOp('add', [rbpVal, ctx.constant(64, 8n)], 64, { stackDelta: 8 });
    ctx.writeRegister(rsp, nextRsp);
    ctx.writeRegister(rbp, read);
    return ctx.finish({
      family: 'integer',
      possibleFaults: faults,
      metadata: { operation: 'leave', stackDelta: 8 },
    });
  }

  if (family === 'enter') {
    const allocSize = operands[0]?.type === 'immediate' ? BigInt(operands[0].value) : 0n;
    const rbp = x86RegisterOperand('rbp');
    const rsp = x86RegisterOperand('rsp');
    const oldRsp = ctx.readRegister(rsp);
    const oldRbp = ctx.readRegister(rbp);
    if (!oldRsp || !oldRbp) return ctx.partial('x86-enter-registers-unmodelled', ['registers']);
    const nextRsp = ctx.valueOp('sub', [oldRsp, ctx.constant(64, 8n)], 64, { stackDelta: -8 });
    ctx.writeMemory(nextRsp, 64, oldRbp, { metadata: { stackAccess: true, enterPush: true } });
    memoryWrites.push(createMemoryAccess({ space: 'memory', addressExpr: nextRsp, widthBits: 64, endian: 'little' }));
    faults.push(...x86MemoryFaults('write', 64));
    ctx.writeRegister(rbp, nextRsp);
    const finalRsp = allocSize > 0n ? ctx.valueOp('sub', [nextRsp, ctx.constant(64, allocSize)], 64, { stackAlloc: allocSize }) : nextRsp;
    ctx.writeRegister(rsp, finalRsp);
    return ctx.finish({
      family: 'integer',
      possibleFaults: faults,
      metadata: { operation: 'enter', allocSize: Number(allocSize) },
    });
  }

  if (family === 'xlatb' || family === 'xlat') {
    const al = x86RegisterOperand('al');
    const rbx = x86RegisterOperand('rbx');
    const alVal = ctx.readRegister(al);
    const rbxVal = ctx.readRegister(rbx);
    if (!alVal || !rbxVal) return ctx.partial('x86-xlat-registers-unmodelled', ['registers']);
    const offset = ctx.coerce(alVal, 8, 64, false);
    const addr = ctx.valueOp('add', [rbxVal, offset], 64, { xlatAddress: true });
    const byteVal = ctx.readMemory(addr, 8, { metadata: { xlat: true } });
    memoryReads.push(createMemoryAccess({ space: 'memory', addressExpr: addr, widthBits: 8, endian: 'little' }));
    faults.push(...x86MemoryFaults('read', 8));
    ctx.writeRegister(al, byteVal);
    return ctx.finish({
      family: 'integer',
      possibleFaults: faults,
      metadata: { operation: 'xlatb' },
    });
  }

  for (let i = 0; i < operands.length; i += 1) {
    const op = operands[i];
    if (op?.type === 'register') {
      const val = ctx.readRegister(op);
      if (val) {
        inputs.push(val);
        registersRead.push(op.register.physicalId);
      }
    } else if (op?.type === 'immediate') {
      inputs.push(ctx.constant(Number(op.widthBits || op.encodedWidthBits || 8), op.value));
    } else if (op?.type === 'memory') {
      const addr = x86EffectiveAddressExpression(ctx.instruction, op);
      const width = Number(op.widthBits || 32);
      if (addr) {
        const memVal = ctx.readMemory(addr.expression, width, { space: addr.space, metadata: { ...addr.metadata, operation: family } });
        inputs.push(memVal);
        memoryReads.push(createMemoryAccess({ space: addr.space, addressExpr: addr.expression, widthBits: width, endian: 'little' }));
        faults.push(...x86MemoryFaults('read', width));
        if (['btc', 'btr', 'bts'].includes(family) && i === 0) {
          memoryWrites.push(createMemoryAccess({ space: addr.space, addressExpr: addr.expression, widthBits: width, endian: 'little' }));
          faults.push(...x86MemoryFaults('write', width));
        }
        for (const reg of [op.memory?.base, op.memory?.index]) {
          if (reg?.physicalId) registersRead.push(reg.physicalId);
        }
      }
    }
  }

  if (family === 'adcx') inputs.push(ctx.readFlag('CF'));
  if (family === 'adox') inputs.push(ctx.readFlag('OF'));
  if (family === 'mulx') {
    const rdx = x86RegisterOperand('rdx');
    const rdxVal = rdx ? ctx.readRegister(rdx) : null;
    if (rdxVal) { inputs.push(rdxVal); registersRead.push('rdx'); }
  }

  const destOperands = [];
  if (family === 'bt') {
    // BT only sets CF, no register destination
  } else if (family === 'mulx' && operands.length >= 2) {
    destOperands.push(operands[0], operands[1]);
  } else if (['btc', 'btr', 'bts'].includes(family)) {
    if (operands[0]?.type === 'register') destOperands.push(operands[0]);
  } else if (operands[0]?.type === 'register') {
    destOperands.push(operands[0]);
  }

  const outputWidths = destOperands.map((d) => Number(d.widthBits || d.register?.viewBits || 32));
  const flagOutputs = ['adcx', 'adox', 'bsf', 'bsr', 'bt', 'btc', 'btr', 'bts', 'popcnt', 'lzcnt', 'tzcnt', 'andn', 'bextr', 'blsi', 'blsmsk', 'blsr', 'bzhi', 'blcfill', 'blci', 'blcic', 'blcmsk', 'blcs', 'blsfill', 'blsic', 't1mskc', 'tzmsk', 'rcl', 'rcr', 'shld', 'shrd'].includes(family);
  if (flagOutputs) {
    outputWidths.push(1);
  }

  const outputs = ctx.intrinsic(`x86.integer.${family}`, inputs, outputWidths, {
    registersRead: [...new Set(registersRead)].sort(),
    registersWritten: [...new Set(destOperands.filter((d) => d.type === 'register').map((d) => d.register.physicalId))].sort(),
    memoryRead: memoryReads.length ? { scope: 'accesses', accesses: memoryReads } : { scope: 'none' },
    memoryWrite: memoryWrites.length ? { scope: 'accesses', accesses: memoryWrites } : { scope: 'none' },
    determinism: 'input-dependent',
    symbolicDetail: 'summary-only',
    metadata: { operation: family, exactArchitecturalSummary: true },
  });

  for (let i = 0; i < destOperands.length; i += 1) {
    const dest = destOperands[i];
    if (dest?.type === 'register') {
      ctx.writeRegister(dest, outputs[i]);
    }
  }

  if (['btc', 'btr', 'bts'].includes(family) && operands[0]?.type === 'memory') {
    const addr = x86EffectiveAddressExpression(ctx.instruction, operands[0]);
    const width = Number(operands[0].widthBits || 32);
    if (addr && outputs[0]) {
      ctx.writeMemory(addr.expression, width, outputs[0], { space: addr.space, metadata: { ...addr.metadata, operation: family } });
    }
  }

  if (flagOutputs && outputs.length > destOperands.length) {
    const flagVal = outputs[outputs.length - 1];
    if (family === 'adcx') ctx.writeFlag('CF', flagVal, { operation: family });
    else if (family === 'adox') ctx.writeFlag('OF', flagVal, { operation: family });
    else if (['bt', 'btc', 'btr', 'bts'].includes(family)) ctx.writeFlag('CF', flagVal, { operation: family });
    else if (['bsf', 'bsr'].includes(family)) ctx.writeFlag('ZF', flagVal, { operation: family });
    else if (['lzcnt', 'tzcnt'].includes(family)) { ctx.writeFlag('CF', flagVal, { operation: family }); ctx.writeFlag('ZF', flagVal, { operation: family }); }
    else if (family === 'popcnt') ctx.writeFlag('ZF', flagVal, { operation: family });
    else {
      ctx.writeFlag('ZF', flagVal, { operation: family });
      ctx.writeFlag('SF', flagVal, { operation: family });
      ctx.writeFlag('CF', flagVal, { operation: family });
      ctx.writeFlag('OF', flagVal, { operation: family });
    }
  }

  return ctx.finish({
    family: hasMemory && operands[0]?.type === 'memory' ? 'memory' : 'integer',
    possibleFaults: faults,
    metadata: { operation: family },
  });
}
