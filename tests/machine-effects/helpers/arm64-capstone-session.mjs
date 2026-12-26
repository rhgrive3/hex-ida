import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../..');
const INSTRUCTION_SIZE = 240;
const OFF_SIZE = 16;
const OFF_MNEMONIC = 42;
const OFF_OPERANDS = 74;

let cachedFactory = null;

function loadCapstoneFactory() {
  if (cachedFactory) return cachedFactory;
  const modulePath = path.join(os.tmpdir(), `hex-arm64-capstone-session-${process.pid}-${Date.now()}-${Math.random().toString(36).slice(2)}.cjs`);
  fs.copyFileSync(path.join(ROOT, 'capstone.js'), modulePath);
  try {
    const require = createRequire(import.meta.url);
    cachedFactory = require(modulePath);
  } finally {
    fs.rmSync(modulePath, { force: true });
  }
  return cachedFactory;
}

const SCRATCH_SIZE = 4096;

export async function createCapstoneArm64Session() {
  const factory = loadCapstoneFactory();
  const M = await factory({ locateFile:(name) => path.join(ROOT, name), print:()=>{}, printErr:()=>{} });
  const csDisasm = typeof M._cs_disasm === 'function'
    ? (h, buf, len, addr, cnt, out) => M._cs_disasm(h, buf, len, BigInt(addr), cnt, out)
    : (h, buf, len, addr, cnt, out) => M.ccall('cs_disasm', 'number', ['number','number','number','number','number','number'], [h, buf, len, BigInt(addr), cnt, out]);
  const csFree = typeof M._cs_free === 'function'
    ? (ptr, cnt) => M._cs_free(ptr, cnt)
    : (ptr, cnt) => M.ccall('cs_free', 'void', ['number','number'], [ptr, cnt]);
  const csInsnName = typeof M._cs_insn_name === 'function'
    ? (h, id) => M._cs_insn_name(h, id)
    : (h, id) => M.ccall('cs_insn_name', 'number', ['number','number'], [h, id]);
  const handlePointer = M._malloc(4);
  const outputPointer = M._malloc(4);
  const scratchPointer = M._malloc(SCRATCH_SIZE);
  const majorPointer = M._malloc(4);
  const minorPointer = M._malloc(4);
  const packedVersion = M.ccall('cs_version', 'number', ['pointer','pointer'], [majorPointer, minorPointer]);
  const version = Object.freeze({
    packed:packedVersion,
    major:M.getValue(majorPointer, 'i32'),
    minor:M.getValue(minorPointer, 'i32'),
  });
  M._free(minorPointer);
  M._free(majorPointer);
  const opened = M.ccall('cs_open', 'number', ['number','number','pointer'], [M.ARCH_ARM64, M.MODE_ARM | M.MODE_LITTLE_ENDIAN, handlePointer]);
  if (opened !== 0) {
    M._free(scratchPointer);
    M._free(outputPointer);
    M._free(handlePointer);
    throw new Error(`arm64-capstone-open-failed:${opened}`);
  }
  const handle = M.getValue(handlePointer, 'i32');

  function decodeBuffer(buffer, length, startAddress) {
    M.setValue(outputPointer, 0, 'i32');
    const count = csDisasm(handle, buffer, length, BigInt(startAddress), 0, outputPointer);
    const pointer = count > 0 ? M.getValue(outputPointer, 'i32') : 0;
    try {
      const instructions = new Array(count);
      for (let index = 0; index < count; index++) {
        const p = pointer + index * INSTRUCTION_SIZE;
        const size = M.getValue(p + OFF_SIZE, 'i16');
        instructions[index] = Object.freeze({
          address:BigInt(M.getValue(p + 8, 'i64')),
          size,
          mnemonic:M.UTF8ToString(p + OFF_MNEMONIC).toLowerCase(),
          opStr:M.UTF8ToString(p + OFF_OPERANDS),
        });
      }
      return Object.freeze(instructions);
    } finally {
      if (count > 0 && pointer) csFree(pointer, count);
    }
  }

  function decode(bytes, startAddress = 0x1000n) {
    const input = bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes);
    if (input.length <= SCRATCH_SIZE) {
      if (input.length) M.writeArrayToMemory(input, scratchPointer);
      return decodeBuffer(scratchPointer, input.length, startAddress);
    }
    const buffer = M._malloc(input.length);
    try {
      M.writeArrayToMemory(input, buffer);
      return decodeBuffer(buffer, input.length, startAddress);
    } finally {
      M._free(buffer);
    }
  }

  function decodeWord(word, startAddress = 0x1000n) {
    M.setValue(scratchPointer, Number(word) | 0, 'i32');
    M.setValue(outputPointer, 0, 'i32');
    const count = csDisasm(handle, scratchPointer, 4, BigInt(startAddress), 1, outputPointer);
    const pointer = count > 0 ? M.getValue(outputPointer, 'i32') : 0;
    if (count <= 0 || !pointer) return null;
    try {
      const size = M.getValue(pointer + OFF_SIZE, 'i16');
      return Object.freeze({
        address:BigInt(M.getValue(pointer + 8, 'i64')),
        size,
        mnemonic:M.UTF8ToString(pointer + OFF_MNEMONIC).toLowerCase(),
        opStr:M.UTF8ToString(pointer + OFF_OPERANDS),
      });
    } finally {
      csFree(pointer, count);
    }
  }

  function instructionName(instructionId) {
    const pointer = csInsnName(handle, Number(instructionId));
    return pointer ? M.UTF8ToString(pointer).toLowerCase() : null;
  }

  function close() {
    M.ccall('cs_close', 'number', ['pointer'], [handlePointer]);
    M._free(scratchPointer);
    M._free(outputPointer);
    M._free(handlePointer);
  }
  return Object.freeze({ decode, decodeWord, instructionName, version, close });
}
