'use strict';
importScripts(
  '../targets/architecture/x86_64/capstone-structured.js',
  '../targets/architecture/riscv64/capstone-structured.js',
  '../../capstone.js',
);

const CS_INSN_STRUCT = 240;
const OFF_SIZE = 16, OFF_MNEMONIC = 42, OFF_OP_STR = 74;
const MAX_SCRATCH_BYTES = 64 * 1024;
let modulePromise = null;
const handles = new Map();
let scratchM = null;
let scratchPtr = 0;
let scratchCap = 0;

function acquireScratchBuffer(M, need) {
  if (scratchM === M && scratchPtr !== 0 && scratchCap >= need) return scratchPtr;
  if (scratchPtr !== 0 && scratchM) {
    const oldM = scratchM;
    const oldPtr = scratchPtr;
    scratchPtr = 0;
    scratchCap = 0;
    scratchM = null;
    oldM._free(oldPtr);
  } else {
    scratchPtr = 0;
    scratchCap = 0;
    scratchM = null;
  }
  const ptr = M._malloc(need);
  if (!ptr) throw new Error('Capstone scratch buffer allocation failed');
  scratchM = M;
  scratchPtr = ptr;
  scratchCap = need;
  return ptr;
}

async function getModule() {
  if (!modulePromise) {
    let pending;
    try {
      pending = Promise.resolve(MCapstone({
        locateFile: (p) => new URL('../../' + p, self.location.href).href,
        print: () => {}, printErr: () => {},
      }));
    } catch (error) {
      throw new Error(`Capstone disassembler initialization: ${error?.message || String(error)}`);
    }
    pending = pending.catch((error) => {
      if (modulePromise === pending) modulePromise = null;
      throw new Error(`Capstone disassembler initialization: ${error?.message || String(error)}`);
    });
    modulePromise = pending;
  }
  return modulePromise;
}

async function handleFor(architecture, decodeProfile = null) {
  const compressedInstructions = architecture === 'riscv64' ? decodeProfile?.compressedInstructions !== false : null;
  const handleKey = architecture === 'riscv64' ? `riscv64:${compressedInstructions ? 'compressed' : 'base'}` : architecture;
  if (handles.has(handleKey)) return handles.get(handleKey);
  const M = await getModule();
  let arch, mode;
  if (architecture === 'arm64') { arch = M.ARCH_ARM64; mode = M.MODE_ARM | M.MODE_LITTLE_ENDIAN; }
  else if (architecture === 'x86_64') { arch = M.ARCH_X86; mode = M.MODE_64 | M.MODE_LITTLE_ENDIAN; }
  else if (architecture === 'riscv64') { arch = M.ARCH_RISCV; mode = M.MODE_RISCV64 | (compressedInstructions ? M.MODE_RISCVC : 0) | M.MODE_LITTLE_ENDIAN; }
  else throw new Error(`Unsupported architecture: ${architecture}`);
  const hp = M._malloc(4);
  if (!hp) throw new Error('Capstone handle allocation failed');
  let opened = false;
  let out = 0;
  try {
    const rc = M.ccall('cs_open', 'number', ['number', 'number', 'pointer'], [arch, mode, hp]);
    if (rc !== 0) throw new Error(`Capstone cannot open ${architecture} (error ${rc})`);
    opened = true;
    const handle = M.getValue(hp, 'i32');
    const skip = M.ccall('cs_option', 'number', ['number', 'number', 'number'], [handle, M.OPT_SKIPDATA, M.OPT_ON]);
    // REG-SKIPDATA-OPTION (tests/phase6/browser/decode-worker.test.mjs):
    // cs_option returning 6 must identify the failed option and close the
    // opened handle before freeing hp. Never cache a partially set up handle.
    if (skip !== 0) throw new Error(`Capstone cannot enable skipdata (error ${skip}): cs_option(CS_OPT_SKIPDATA)`);
    if (architecture === 'x86_64') {
      globalThis.HexX86CapstoneStructured.verifyVersion(M);
      const detailRc = M.ccall('cs_option', 'number', ['number', 'number', 'number'], [handle, M.OPT_DETAIL, M.OPT_ON]);
      if (detailRc !== 0) throw new Error(`Capstone cannot enable x86 detail (error ${detailRc})`);
    } else if (architecture === 'riscv64') {
      globalThis.HexRiscv64CapstoneStructured.verifyVersion(M);
      const detailRc = M.ccall('cs_option', 'number', ['number', 'number', 'number'], [handle, M.OPT_DETAIL, M.OPT_ON]);
      if (detailRc !== 0) throw new Error(`Capstone cannot enable RISC-V detail (error ${detailRc})`);
    }
    out = M._malloc(4);
    if (!out) throw new Error('Capstone output pointer allocation failed');
    const state = { M, hp, handle, out };
    handles.set(handleKey, state);
    return state;
  } catch (error) {
    if (out) M._free(out);
    if (opened) {
      try { M.ccall('cs_close', 'number', ['pointer'], [hp]); }
      catch (failure) { console.warn('[capstone-disasm-worker] close failed', failure); }
    }
    M._free(hp);
    throw error;
  }
}


function arm64PauthLrFallback(bytes, offset, address) {
  if (!(bytes instanceof Uint8Array) || offset < 0 || offset + 4 > bytes.length) return null;
  const word = (bytes[offset]
    | (bytes[offset + 1] << 8)
    | (bytes[offset + 2] << 16)
    | (bytes[offset + 3] << 24)) >>> 0;
  const base = { address, size:4, decodeFallback:'arm64-feat-pauth-lr', rawEncoding:word };
  if (word === 0xdac1a3fe) return { ...base, mnemonic:'paciasppc', opStr:'' };
  if (word === 0xdac1a7fe) return { ...base, mnemonic:'pacibsppc', opStr:'' };

  const immediateClass = (word & 0xffe0001f) >>> 0;
  if (immediateClass === 0x5500001f || immediateClass === 0x5520001f) {
    const offsetBytes = BigInt((word >>> 5) & 0xffff) * 4n;
    const target = BigInt.asUintN(64, BigInt(address) - offsetBytes);
    return {
      ...base,
      mnemonic: immediateClass === 0x5500001f ? 'retaasppc' : 'retabsppc',
      opStr:`0x${target.toString(16)}`,
      pauthLrPcOffsetBytes:offsetBytes,
    };
  }

  const registerClass = (word & 0xffffffe0) >>> 0;
  if (registerClass === 0xd65f0be0 || registerClass === 0xd65f0fe0) {
    const rm = word & 0x1f;
    return {
      ...base,
      mnemonic: registerClass === 0xd65f0be0 ? 'retaasppcr' : 'retabsppcr',
      opStr: rm === 31 ? 'xzr' : `x${rm}`,
    };
  }
  return null;
}

const PRIORITY_ORDER = Object.assign(Object.create(null), {
  visible: 0,
  current: 0,
  near: 1,
  prefetch: 2,
  idle: 3,
});

function priorityValueOf(p) {
  if (typeof p !== 'string') return 0;
  const key = p.toLowerCase();
  return Object.hasOwn(PRIORITY_ORDER, key) ? PRIORITY_ORDER[key] : 0;
}

const queue = [];
let processing = false;
let activeRequestId = null;
const cancelledIds = new Set();

async function decodeMessage(msg) {
  try {
    const { M, handle, out } = await handleFor(msg.architecture, msg.riscvIsa || null);
    if (cancelledIds.has(msg.id)) {
      cancelledIds.delete(msg.id);
      return;
    }
    let bytes;
    if (msg.bytes instanceof Uint8Array) bytes = msg.bytes;
    else if (msg.bytes instanceof ArrayBuffer) bytes = new Uint8Array(msg.bytes);
    else if (ArrayBuffer.isView(msg.bytes)) bytes = new Uint8Array(msg.bytes.buffer, msg.bytes.byteOffset, msg.bytes.byteLength);
    else throw new TypeError('disassembly bytes must be binary');
    if (bytes.byteLength > 1024 * 1024) throw new Error('disassembly request exceeds 1 MiB');
    const need = Math.max(1, bytes.length);
    const useScratch = need <= MAX_SCRATCH_BYTES;
    const buf = useScratch ? acquireScratchBuffer(M, need) : M._malloc(need);
    if (!buf) throw new Error('Capstone buffer allocation failed');
    try {
      if (bytes.length) M.writeArrayToMemory(bytes, buf);
      const baseAddress = BigInt(msg.address);
      const count = M.ccall('cs_disasm', 'number', ['number','number','number','number','number','number'],
        [handle, buf, bytes.length, baseAddress, 0, out]);
      // REG-DECODE-DIAGNOSTIC (tests/phase6/browser/decode-worker.test.mjs):
      // one ARM64 byte at 0x1234 cannot yield a successful empty page.
      // An explicitly empty input remains a valid no-op.
      if (!count && bytes.length) {
        const error = new Error(`Capstone could not decode ${msg.architecture} at 0x${baseAddress.toString(16)}`);
        // REG-RESYNC-ERROR: a short candidate with CS_ERR_OK is a miss.
        // A decoder error must still stop the search (viewer-variable.test.mjs).
        if (M._cs_errno?.(handle) === 0) error.code = 'NO_INSTRUCTION';
        throw error;
      }
      const base = count ? M.getValue(out, 'i32') : 0;
      const instructions = [];
      let consumed = 0;
      try {
        for (let i = 0; i < count; i++) {
          const p = base + i * CS_INSN_STRUCT;
          const size = M.getValue(p + OFF_SIZE, 'i16');
          // REG-DECODE-SIZE (tests/phase6/browser/decode-worker.test.mjs):
          // reject an eight-byte row over four input bytes before parsing it.
          if (!(size > 0) || consumed + size > bytes.length) throw new Error('Capstone returned an invalid instruction size');
          const instructionAddress = baseAddress + BigInt(consumed);
          if (msg.architecture === 'x86_64') {
            instructions.push(globalThis.HexX86CapstoneStructured.parseInstruction(M, handle, p, {
              address:instructionAddress,
              mode:'long-64',
            }));
          } else if (msg.architecture === 'riscv64') {
            instructions.push(globalThis.HexRiscv64CapstoneStructured.parseInstruction(M, handle, p, {
              address:instructionAddress,
              mode:msg.riscvIsa?.compressedInstructions === false ? 'rv64im' : 'rv64imc',
              isaIdentity:msg.riscvIsa?.canonical ?? null,
              isaEvidence:msg.riscvIsa?.evidence ?? null,
              instructionAlignment:msg.riscvIsa?.instructionAlignment ?? null,
              compressedInstructions:msg.riscvIsa?.compressedInstructions ?? null,
            }));
          } else {
            const mnemonic = M.UTF8ToString(p + OFF_MNEMONIC);
            const fallback = mnemonic === '.byte' && size === 4
              ? arm64PauthLrFallback(bytes, consumed, instructionAddress)
              : null;
            instructions.push(fallback || {
              address: instructionAddress,
              size,
              mnemonic,
              opStr: M.UTF8ToString(p + OFF_OP_STR),
            });
          }
          consumed += size;
        }
      } finally {
        if (base) M.ccall('cs_free', 'void', ['number','number'], [base, count]);
      }
      if (cancelledIds.has(msg.id)) {
        cancelledIds.delete(msg.id);
        return;
      }
      self.postMessage({ id: msg.id, ok: true, instructions, bytesConsumed: consumed });
    } finally { if (!useScratch) M._free(buf); }
  } catch (error) {
    if (cancelledIds.has(msg.id)) {
      cancelledIds.delete(msg.id);
      return;
    }
    try {
      self.postMessage({ id:msg.id, ok:false, error:error?.message || String(error), code:error?.code });
    } catch (postErr) {
      if (typeof console !== 'undefined' && typeof console.warn === 'function') {
        console.warn('[capstone-disasm-worker] postMessage failed:', postErr?.message || String(postErr));
      }
    }
  }
}

async function processQueue() {
  if (processing) return;
  processing = true;
  try {
    while (queue.length > 0) {
      const { msg } = queue.shift();
      if (cancelledIds.has(msg.id)) {
        cancelledIds.delete(msg.id);
        continue;
      }
      activeRequestId = msg.id;
      try {
        await decodeMessage(msg);
      } finally {
        if (activeRequestId === msg.id) activeRequestId = null;
        cancelledIds.delete(msg.id);
      }
    }
  } finally {
    processing = false;
  }
}

self.onmessage = (event) => {
  const msg = event.data;
  if (!msg) return;
  if (msg.t === 'cancel') {
    if (msg.id != null) {
      if (activeRequestId === msg.id) {
        cancelledIds.add(msg.id);
        return;
      }
      const idx = queue.findIndex((j) => j.msg.id === msg.id);
      if (idx >= 0) queue.splice(idx, 1);
    }
    return;
  }

  // Generation safety: a bare id cannot distinguish two live generations of
  // the same id (active A + queued B). Cancelling by id would then hit the
  // wrong generation, so live id reuse is rejected fail-closed at entry.
  // Sequential reuse after settle/cancel remains valid.
  if (msg.id != null
      && (activeRequestId === msg.id
        || queue.some((pending) => pending.msg.id === msg.id)
        || cancelledIds.has(msg.id))) {
    self.postMessage({ id: msg.id, ok: false, error: `duplicate live request id: ${msg.id}` });
    return;
  }

  const pVal = priorityValueOf(msg.priority);
  let insertIdx = queue.length;
  for (let i = 0; i < queue.length; i++) {
    if (queue[i].pVal > pVal) {
      insertIdx = i;
      break;
    }
  }
  queue.splice(insertIdx, 0, { msg, pVal });
  processQueue();
};
