'use strict';

importScripts('./capstone-structured.js', '../../../../capstone.js');

const MAX_DECODE_BYTES = 64 * 1024;
const MAX_QUEUE_LENGTH = 64;
const MAX_U64 = (1n << 64n) - 1n;
let decoderPromise = null;
let semanticModulePromise = null;
let provenanceModulePromise = null;
let processing = false;
let activeId = null;
let latestGeneration = null;
const queue = [];
const cancelledIds = new Set();

function isValidGeneration(generation) {
  return typeof generation === 'number' && Number.isFinite(generation);
}

function isStaleGeneration(message) {
  if (message?.generation == null) return false;
  if (!isValidGeneration(message.generation)) return true;
  return latestGeneration != null && message.generation < latestGeneration;
}

function exactAddress(value, code) {
  if (typeof value === 'bigint' && value >= 0n && value <= MAX_U64) return value;
  if (typeof value === 'number' && Number.isSafeInteger(value) && value >= 0) return BigInt(value);
  if (typeof value === 'string' && /^(?:0[xX][0-9a-fA-F]+|0|[1-9]\d*)$/.test(value)) {
    const parsed = BigInt(value);
    if (parsed >= 0n && parsed <= MAX_U64) return parsed;
  }
  throw new TypeError(code);
}

function exactLength(row) {
  const value = row.length ?? row.size;
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 1 || value > 15) {
    throw new TypeError('x86-semantic-function-decoder-revalidation-length-invalid');
  }
  return value;
}

function serializedRows(input) {
  const source = input?.instructions;
  if (!Array.isArray(source) || source.length === 0) {
    throw new TypeError('x86-semantic-function-decoder-revalidation-instructions-required');
  }
  const rows = [];
  let totalBytes = 0;
  for (const row of source) {
    if (!row || typeof row !== 'object' || Array.isArray(row)) {
      throw new TypeError('x86-semantic-function-decoder-revalidation-row-required');
    }
    const address = exactAddress(row.address, 'x86-semantic-function-decoder-revalidation-address-invalid');
    const bytes = row.rawBytes instanceof Uint8Array ? row.rawBytes.slice() : null;
    const length = exactLength(row);
    if (!bytes || bytes.length !== length) {
      throw new TypeError('x86-semantic-function-decoder-revalidation-bytes-invalid');
    }
    totalBytes += length;
    if (totalBytes > MAX_DECODE_BYTES) throw new RangeError('x86-semantic-function-decoder-revalidation-too-large');
    rows.push(Object.freeze({ address, length, bytes, origin:row.origin ?? null }));
  }
  return Object.freeze({ rows:Object.freeze(rows), totalBytes });
}

async function decoder() {
  if (!decoderPromise) decoderPromise = (async () => {
    const M = await MCapstone({
      locateFile:(path) => new URL('../../../../' + path, self.location.href).href,
      print:() => {},
      printErr:() => {},
    });
    globalThis.HexX86CapstoneStructured.verifyVersion(M);
    let handlePointer = 0;
    let outputPointer = 0;
    let opened = false;
    try {
      handlePointer = M._malloc(4);
      if (!handlePointer) throw new Error('x86-semantic-revalidation-alloc-failed');
      const rc = M.ccall('cs_open', 'number', ['number','number','pointer'], [
        M.ARCH_X86,
        M.MODE_64 | M.MODE_LITTLE_ENDIAN,
        handlePointer,
      ]);
      if (rc !== 0) throw new Error(`x86-semantic-function-capstone-open:${rc}`);
      opened = true;
      const handle = M.getValue(handlePointer, 'i32');
      M.ccall('cs_option', 'number', ['number','number','number'], [handle, M.OPT_SKIPDATA, M.OPT_OFF]);
      const detailRc = M.ccall('cs_option', 'number', ['number','number','number'], [handle, M.OPT_DETAIL, M.OPT_ON]);
      if (detailRc !== 0) throw new Error(`x86-semantic-function-capstone-detail:${detailRc}`);
      outputPointer = M._malloc(4);
      if (!outputPointer) throw new Error('x86-semantic-revalidation-alloc-failed');
      return Object.freeze({ M, handle, handlePointer, outputPointer });
    } catch (error) {
      if (outputPointer) M._free(outputPointer);
      if (opened && handlePointer) {
        try { M.ccall('cs_close', 'number', ['pointer'], [handlePointer]); } catch { /* preserve initialization failure */ }
      }
      if (handlePointer) M._free(handlePointer);
      throw error;
    }
  })().catch((error) => { decoderPromise = null; throw error; });
  return decoderPromise;
}

function sameBytes(left, right) {
  if (!(left instanceof Uint8Array) || left.length !== right.length) return false;
  for (let index = 0; index < right.length; index++) if (left[index] !== right[index]) return false;
  return true;
}

async function revalidateAndAnalyze(message) {
  const architecture = message?.input?.architecture ?? 'x86_64';
  if (architecture !== 'x86_64') {
    throw new TypeError('x86-semantic-function-decoder-revalidation-architecture-mismatch');
  }
  const serialized = serializedRows(message.input);
  const { M, handle, outputPointer } = await decoder();
  provenanceModulePromise ||= import('./runtime-provenance.js').catch((error) => { provenanceModulePromise = null; throw error; });
  const { markReceiverRevalidatedX86Row } = await provenanceModulePromise;
  if (cancelledIds.has(message.id)) return null;
  const buffer = M._malloc(15);
  if (!buffer) throw new Error('x86-semantic-revalidation-alloc-failed');
  const instructions = [];
  try {
    for (const expected of serialized.rows) {
      if (cancelledIds.has(message.id)) return null;
      M.writeArrayToMemory(expected.bytes, buffer);
      const count = M.ccall('cs_disasm', 'number', ['number','number','number','number','number','number'], [
        handle, buffer, expected.bytes.length, expected.address, 1, outputPointer,
      ]);
      const base = count ? M.getValue(outputPointer, 'i32') : 0;
      try {
        if (count !== 1 || !base) {
          throw new Error('x86-semantic-function-decoder-revalidation-incomplete');
        }
        const size = M.getValue(base + 16, 'i16');
        if (size !== expected.length) {
          throw new Error('x86-semantic-function-decoder-revalidation-boundary-mismatch');
        }
        const decoded = globalThis.HexX86CapstoneStructured.parseInstruction(M, handle, base, {
          address:expected.address,
          mode:'long-64',
          origin:expected.origin,
        });
        if (!sameBytes(decoded.rawBytes, expected.bytes)) {
          throw new Error('x86-semantic-function-decoder-revalidation-byte-mismatch');
        }
        instructions.push(markReceiverRevalidatedX86Row(decoded));
      } finally {
        if (base) M.ccall('cs_free', 'void', ['number','number'], [base, count]);
      }
    }
  } finally {
    if (buffer) M._free(buffer);
  }
  if (instructions.length !== serialized.rows.length) {
    throw new Error('x86-semantic-function-decoder-revalidation-incomplete');
  }
  if (cancelledIds.has(message.id)) return null;
  semanticModulePromise ||= import('./semantic-function.js').catch((error) => { semanticModulePromise = null; throw error; });
  const { analyzeDecodedSemanticFunction } = await semanticModulePromise;
  if (cancelledIds.has(message.id)) return null;
  return await analyzeDecodedSemanticFunction({
    ...message.input,
    architecture:'x86_64',
    decoderSemanticVersion:'capstone-5-x86-structured-v2',
    instructions,
  });
}

async function run(message) {
  if (isStaleGeneration(message)) return;
  activeId = message.id;
  const genFields = message.generation != null ? { generation:message.generation } : {};
  try {
    const result = await revalidateAndAnalyze(message);
    if (cancelledIds.delete(message.id) || isStaleGeneration(message) || result == null) return;
    self.postMessage({ id:message.id, ...genFields, ok:true, result });
  } catch (error) {
    if (cancelledIds.delete(message.id) || isStaleGeneration(message)) return;
    self.postMessage({ id:message.id, ...genFields, ok:false, error:error?.message || String(error) });
  } finally {
    if (activeId === message.id) activeId = null;
    cancelledIds.delete(message.id);
  }
}

async function processQueue() {
  if (processing) return;
  processing = true;
  try {
    while (queue.length) {
      const message = queue.shift();
      if (cancelledIds.delete(message.id) || isStaleGeneration(message)) continue;
      await run(message);
    }
  } finally {
    processing = false;
  }
}

self.onmessage = (event) => {
  const message = event.data;
  if (!message) return;
  if (message.t === 'cancel') {
    if (message.id != null) {
      const index = queue.findIndex((queued) => queued.id === message.id);
      if (index >= 0) {
        queue.splice(index, 1);
      } else if (activeId === message.id) {
        cancelledIds.add(message.id);
      }
    }
    return;
  }
  if (message.t !== 'semanticFunction') {
    self.postMessage({ id:message.id, ok:false, error:'x86-semantic-function-decoder-revalidation-message-invalid' });
    return;
  }
  if (message.generation != null) {
    if (!isValidGeneration(message.generation)) return;
    if (latestGeneration != null && message.generation < latestGeneration) return;
    if (latestGeneration == null || message.generation > latestGeneration) {
      latestGeneration = message.generation;
      for (let i = queue.length - 1; i >= 0; i--) {
        if (isStaleGeneration(queue[i])) queue.splice(i, 1);
      }
    }
  }
  if (queue.length >= MAX_QUEUE_LENGTH) {
    const genFields = message.generation != null ? { generation:message.generation } : {};
    self.postMessage({ id:message.id, ...genFields, ok:false, error:'x86-semantic-function-decoder-revalidation-queue-full' });
    return;
  }
  queue.push(message);
  processQueue();
};
