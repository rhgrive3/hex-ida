import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';

import '../../../js/targets/architecture/x86_64/capstone-structured.js';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../..');
const SCRATCH_SIZE = 16384;
let cachedFactory = null;

function loadCapstoneFactory() {
  if (cachedFactory) return cachedFactory;
  const modulePath = path.join(os.tmpdir(), `hex-p5-capstone-session-${process.pid}-${Date.now()}-${Math.random().toString(36).slice(2)}.cjs`);
  fs.copyFileSync(path.join(root, 'capstone.js'), modulePath);
  try {
    const require = createRequire(import.meta.url);
    cachedFactory = require(modulePath);
  } finally {
    fs.rmSync(modulePath, { force: true });
  }
  return cachedFactory;
}

export async function createCapstoneX86Session() {
  const factory = loadCapstoneFactory();
  const M = await factory({ locateFile:(name) => path.join(root, name), print:()=>{}, printErr:()=>{} });
  const csDisasm = typeof M._cs_disasm === 'function'
    ? (h, buf, len, addr, cnt, out) => M._cs_disasm(h, buf, len, BigInt(addr), cnt, out)
    : (h, buf, len, addr, cnt, out) => M.ccall('cs_disasm', 'number', ['number','number','number','number','number','number'], [h, buf, len, BigInt(addr), cnt, out]);
  const csFree = typeof M._cs_free === 'function'
    ? (ptr, cnt) => M._cs_free(ptr, cnt)
    : (ptr, cnt) => M.ccall('cs_free', 'void', ['number','number'], [ptr, cnt]);
  const csInsnName = typeof M._cs_insn_name === 'function'
    ? (h, id) => M._cs_insn_name(h, id)
    : (h, id) => M.ccall('cs_insn_name', 'number', ['number','number'], [h, id]);
  const bridge = globalThis.HexX86CapstoneStructured;
  bridge.verifyVersion(M);
  const handlePointer = M._malloc(4);
  const outputPointer = M._malloc(4);
  const scratchPointer = M._malloc(SCRATCH_SIZE);
  const opened = M.ccall('cs_open', 'number', ['number','number','pointer'], [M.ARCH_X86, M.MODE_64 | M.MODE_LITTLE_ENDIAN, handlePointer]);
  if (opened !== 0) {
    M._free(scratchPointer);
    M._free(outputPointer);
    M._free(handlePointer);
    throw new Error(`phase5-capstone-open-failed:${opened}`);
  }
  const handle = M.getValue(handlePointer, 'i32');
  const detail = M.ccall('cs_option', 'number', ['number','number','number'], [handle, M.OPT_DETAIL, M.OPT_ON]);
  if (detail !== 0) {
    M.ccall('cs_close', 'number', ['pointer'], [handlePointer]);
    M._free(scratchPointer);
    M._free(outputPointer);
    M._free(handlePointer);
    throw new Error(`phase5-capstone-detail-failed:${detail}`);
  }

  function decode(bytes, startAddress) {
    const input = bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes);
    const useScratch = input.length <= SCRATCH_SIZE;
    const buffer = useScratch ? scratchPointer : M._malloc(input.length);
    if (input.length) M.writeArrayToMemory(input, buffer);
    M.setValue(outputPointer, 0, 'i32');
    const count = csDisasm(handle, buffer, input.length, BigInt(startAddress), 0, outputPointer);
    const pointer = count > 0 ? M.getValue(outputPointer, 'i32') : 0;
    try {
      const instructions = new Array(count);
      for (let index = 0; index < count; index++) {
        const instructionPointer = pointer + index * bridge.ABI.instructionSize;
        const address = BigInt(M.getValue(instructionPointer + 8, 'i64'));
        instructions[index] = bridge.parseInstruction(M, handle, instructionPointer, { address, mode:'long-64' });
      }
      return instructions;
    } finally {
      if (count > 0 && pointer) csFree(pointer, count);
      if (!useScratch) M._free(buffer);
    }
  }

  function instructionName(instructionId) {
    const pointer = csInsnName(handle, Number(instructionId));
    return pointer ? M.UTF8ToString(pointer) : null;
  }

  function close() {
    M.ccall('cs_close', 'number', ['pointer'], [handlePointer]);
    M._free(scratchPointer);
    M._free(outputPointer);
    M._free(handlePointer);
  }
  return Object.freeze({ decode, instructionName, close });
}
