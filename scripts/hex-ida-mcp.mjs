#!/usr/bin/env node
/*
 * Hex-IDA Local Stdio MCP Server (JSON-RPC 2.0 over stdio).
 *
 * Pure additive companion for PC/CLI AI agents (Claude Code, Cursor, Gemini CLI).
 * Existing in-browser AI agent (js/agent/*) remains completely untouched for iOS/mobile.
 * Uses only Node 18.20+ / 22 standard APIs and Hex-IDA core modules under js/.
 */

import fs from 'node:fs';
import { readFile, stat as fsStat, realpath as fsRealpath } from 'node:fs/promises';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { AsyncLocalStorage } from 'node:async_hooks';
import { Worker as Thread } from 'node:worker_threads';
import { File as NodeBufferFile } from 'node:buffer';

import { openBinary } from '../js/binary/index.js';
import { isElfMappingSymbol } from '../js/binary/elf-aarch64-mapping.js';
import { extractCallGraphFromProgram, runWasmStructuralAnalysis } from '../js/analysis/wasm-suite.js';
import { displayFrameSave, displayStackSlots, displayRetX0, displayGlobalSlots, displayReadonlyWords, restoreStackAddress } from '../js/decompiler/linked-arm64-display.js';
import { idaStyleText } from '../js/decompiler/ida-style.js';
import { projectElfStringDisplay } from '../js/decompiler/elf-string-display.js';
import { vendorOf, learnVendors } from '../js/vendors.js';
import { Backend, CHUNK_ROWS } from '../js/backend.js';
import { ArtifactStore } from '../js/core/artifacts/store.js';
import { MemoryArtifactBackend } from '../js/core/artifacts/backends.js';
import { ArtifactAnalysisOrchestrator } from '../js/cache/artifact-orchestration.js';
import { App } from '../js/app.js';
import { Store } from '../js/state.js';
import { SymbolIndex } from '../js/symbols.js';
import { EMPTY_NOTES } from '../js/names.js';
import { AnalysisQueryAPI, createAppAnalysisQueryAdapter } from '../js/analysis/query/index.js';
import { hasOnlyLocalStackAccess } from '../js/analysis/query/app-adapter.js';

export const MAX_FRAME_BYTES = 4 * 1024 * 1024;
export const MAX_HEADER_BYTES = 16 * 1024;
export const MAX_BINARY_BYTES = 128 * 1024 * 1024;
export const MAX_SESSIONS = 2;
export const DEFAULT_MAX_EXPANDED_NODES = 10_000;
const SERVER_NAME = 'hex-ida-mcp';
const SERVER_VERSION = '1.0.0';
const DEFAULT_PROTOCOL_VERSION = '2024-11-05';
const ARM64_ARCH_RE = /^(arm64|arm64e|arm64_32|arm64ec|aarch64|aarch64_be)$/i;

// CLI-R2-003: keep the stdio loop responsive during regex evaluation.
// Pass the pattern as data to a disposable worker.
export async function matchSymbolRegex(query, candidates, timeoutMs = 5000) {
  if (!query) throw new Error('Regex pattern must not be empty');
  if (query.length > 4096) throw new Error('Regex pattern exceeds 4096 characters');
  const worker = new Thread(`
    const { parentPort, workerData } = require('node:worker_threads');
    const re = new RegExp(workerData.query, 'i');
    parentPort.postMessage(workerData.candidates.filter(value => re.test(value)));
  `, { eval: true, workerData: { query, candidates } });
  let timer;
  try {
    const matches = await new Promise((resolve, reject) => {
      timer = setTimeout(() => reject(new Error('Regex search timed out')), timeoutMs);
      worker.once('message', resolve);
      worker.once('error', error => reject(error.name === 'SyntaxError'
        ? new Error(`Invalid regex pattern: ${error.message}`) : error));
      worker.once('exit', () => reject(new Error('Regex search stopped before completion')));
    });
    return new Set(matches);
  } finally {
    clearTimeout(timer);
    await worker.terminate();
  }
}

/* ── Self-contained CJS worker bootstrap (eval: true) ───────── */

export const INLINE_WORKER_BOOTSTRAP = `'use strict';
(async () => {
  const { parentPort, workerData } = require('node:worker_threads');
  const fs = require('node:fs');
  const path = require('node:path');
  const vm = require('node:vm');
  const { fileURLToPath } = require('node:url');

  const entryUrl = new URL(workerData.url);
  globalThis.self = globalThis;
  globalThis.location = entryUrl;

  globalThis.postMessage = (message, transfer) => {
    parentPort.postMessage({ kind: 'message', message }, transfer);
  };

  const listeners = new Map();
  globalThis.addEventListener = (type, fn) => {
    if (typeof fn !== 'function') return;
    let set = listeners.get(type);
    if (!set) {
      set = new Set();
      listeners.set(type, set);
    }
    set.add(fn);
  };
  globalThis.removeEventListener = (type, fn) => {
    const set = listeners.get(type);
    if (set) set.delete(fn);
  };

  globalThis.fetch = async () => {
    throw new Error('hex-ida-mcp: network fetch disabled in worker');
  };

  globalThis.importScripts = (...urls) => {
    for (const rawUrl of urls) {
      const resolved = new URL(rawUrl, entryUrl);
      const file = fileURLToPath(resolved);
      const source = fs.readFileSync(file, 'utf8');
      if (path.basename(file) === 'capstone.js') {
        const wrapped = '(function(require,__dirname,__filename,module,exports){'
          + source
          + '\\nreturn typeof MCapstone !== "undefined" ? MCapstone : (module.exports && (module.exports.default || module.exports));})';
        const factory = vm.runInThisContext(wrapped, { filename: file });
        const mod = { exports: {} };
        globalThis.MCapstone = factory(require, path.dirname(file), file, mod, mod.exports);
      } else {
        vm.runInThisContext(source, { filename: file });
      }
    }
  };

  if (workerData.type === 'module') {
    await import(entryUrl.href);
  } else {
    globalThis.importScripts(entryUrl.href);
  }

  parentPort.on('message', (message) => {
    const event = { data: message };
    Promise.resolve().then(async () => {
      if (typeof globalThis.onmessage === 'function') {
        await globalThis.onmessage(event);
      }
      const set = listeners.get('message');
      if (set) {
        for (const fn of [...set]) {
          await fn(event);
        }
      }
    }).catch((err) => {
      parentPort.postMessage({ kind: 'error', message: String(err?.stack ?? err) });
    });
  });

  parentPort.postMessage({ kind: 'ready' });
})().catch((err) => {
  try {
    const { parentPort } = require('node:worker_threads');
    if (parentPort) {
      parentPort.postMessage({ kind: 'error', message: String(err?.stack ?? err) });
    }
  } catch {
    /* ignore */
  }
  process.exitCode = 1;
});
`;

/* ── Session-scoped Node Worker transport ───────────────────── */

const allLiveWorkers = new Set();
const workerOwnerStorage = new AsyncLocalStorage();

export class McpNodeWorker {
  constructor(url, options = {}) {
    this.ready = false;
    this.queue = [];
    this.listeners = new Map();
    this.closed = false;
    this.termination = null;
    this.ownerBucket = workerOwnerStorage.getStore() || null;
    this.thread = new Thread(INLINE_WORKER_BOOTSTRAP, {
      eval: true,
      workerData: { url: String(url), type: options.type ?? 'classic' },
      stdout: true,
      stderr: true,
      resourceLimits: { maxOldGenerationSizeMb: 512 },
    });
    // A synchronous Worker constructor failure must not register a phantom
    // transport with no thread to terminate (REG-MCP-AARCH64-ELF-UNAVAILABLE).
    if (this.ownerBucket) this.ownerBucket.add(this);
    allLiveWorkers.add(this);

    if (this.thread.stdout) {
      this.thread.stdout.on('data', (chunk) => {
        try { process.stderr.write(chunk); } catch { /* ignore */ }
      });
    }
    if (this.thread.stderr) {
      this.thread.stderr.on('data', (chunk) => {
        try { process.stderr.write(chunk); } catch { /* ignore */ }
      });
    }

    this.timer = setTimeout(() => {
      this.emit('error', { message: 'worker-boot-timeout' });
      void this.terminate();
    }, 15_000);
    if (typeof this.timer.unref === 'function') this.timer.unref();

    this.thread.on('message', (packet) => {
      if (!packet || typeof packet !== 'object') return;
      if (packet.kind === 'ready') {
        clearTimeout(this.timer);
        this.ready = true;
        const pending = this.queue;
        this.queue = [];
        for (const [message, transfer] of pending) {
          this.thread.postMessage(message, transfer);
        }
      } else if (packet.kind === 'message') {
        this.emit('message', { data: packet.message });
      } else {
        this.emit('error', { message: packet.message || 'worker-error' });
      }
    });

    this.thread.on('error', (error) => {
      this.emit('error', { message: error?.message || String(error), error });
    });

    this.thread.on('exit', (code) => {
      clearTimeout(this.timer);
      allLiveWorkers.delete(this);
      if (this.ownerBucket) this.ownerBucket.delete(this);
      if (!this.closed) {
        this.emit('error', { message: `worker-exited:${code}` });
      }
    });
  }

  emit(type, event) {
    const handler = this[`on${type}`];
    if (typeof handler === 'function') handler(event);
    const set = this.listeners.get(type);
    if (set) {
      for (const fn of [...set]) fn(event);
    }
  }

  addEventListener(type, fn) {
    if (typeof fn !== 'function') return;
    let set = this.listeners.get(type);
    if (!set) {
      set = new Set();
      this.listeners.set(type, set);
    }
    set.add(fn);
  }

  removeEventListener(type, fn) {
    this.listeners.get(type)?.delete(fn);
  }

  postMessage(message, transfer) {
    if (this.closed) throw new Error('worker-closed');
    if (this.ready) this.thread.postMessage(message, transfer);
    else this.queue.push([message, transfer]);
  }

  terminate() {
    if (this.termination) return this.termination;
    this.closed = true;
    clearTimeout(this.timer);
    this.queue = [];
    this.termination = Promise.resolve(this.thread.terminate()).finally(() => {
      allLiveWorkers.delete(this);
      if (this.ownerBucket) this.ownerBucket.delete(this);
    });
    return this.termination;
  }
}

function installMcpWorkerGlobal() {
  if (globalThis.Worker !== McpNodeWorker) {
    globalThis.Worker = McpNodeWorker;
  }
}

function withWorkerOwner(bucket, fn) {
  return workerOwnerStorage.run(bucket, fn);
}

/* ── Tool Definitions (MCP tools/list) ──────────────────────── */

export const TOOL_DEFINITIONS = Object.freeze([
  {
    name: 'open_binary',
    description: 'Open and structurally analyze a local Mach-O, ELF, or PE binary (symbols, functions, strings, callgraph, RTTI/ObjC class tree).',
    inputSchema: {
      type: 'object',
      properties: {
        path: { type: 'string', description: 'Local file path. Relative to --root, or to the server working directory if --root is not set.' },
        arch: { type: 'string', description: 'Optional preferred architecture slice for Universal/Fat Mach-O binaries.' },
      },
      required: ['path'],
    },
  },
  {
    name: 'search_symbols',
    description: 'Search functions, symbols, strings, or classes in an opened binary.',
    inputSchema: {
      type: 'object',
      properties: {
        query: { type: 'string', description: 'Substring to match (use an empty string to list all results of the selected kind), or a non-empty regex pattern.' },
        path: { type: 'string', description: 'Optional binary path; defaults to the most recently active open binary.' },
        kind: { type: 'string', enum: ['all', 'function', 'symbol', 'string', 'class'], description: 'Filter by entity kind (default: all).' },
        regex: { type: 'boolean', description: 'Interpret query as a case-insensitive regular expression (default: false).' },
        limit: { type: 'integer', minimum: 1, maximum: 500, description: 'Maximum results to return (default: 50).' },
        offset: { type: 'integer', minimum: 0, description: 'Pagination offset (default: 0).' },
      },
      required: ['query'],
    },
  },
  {
    name: 'get_class_tree',
    description: 'Return the recovered C++/ObjC/Swift virtual class & folder tree with optional SDK and noise filtering.',
    inputSchema: {
      type: 'object',
      properties: {
        path: { type: 'string', description: 'Optional binary path; defaults to the most recently active open binary.' },
        query: { type: 'string', description: 'Optional substring filter for folder/class names.' },
        hideSdk: { type: 'boolean', description: 'Hide known SDK/vendor namespaces and classes (default: true).' },
        hideNoise: { type: 'boolean', description: 'Hide unclassified/tiny noise folders (default: true).' },
        maxDepth: { type: 'integer', minimum: 1, maximum: 16, description: 'Maximum tree depth (default: 4).' },
        limit: { type: 'integer', minimum: 1, maximum: 500, description: 'Maximum nodes to return (default: 100).' },
      },
    },
  },
  {
    name: 'decompile_function',
    description: 'Decompile an ARM64 function to pseudo-C, inspect unlinked Mach-O ARM64 relocations as assembly, or disassemble a verified AArch64 ELF PLT thunk.',
    inputSchema: {
      type: 'object',
      properties: {
        address: { type: 'string', description: 'Exact function start address. Prefix hexadecimal with 0x (e.g. "0x100004000"); digits without a prefix are decimal.' },
        name: { type: 'string', description: 'Function symbol name (used when address is omitted).' },
        path: { type: 'string', description: 'Optional binary path; defaults to the most recently active open binary.' },
        style: { type: 'string', enum: ['ida', 'raw', 'relocations'], description: 'Output: "ida" (default), "raw" pseudo-C, or "relocations" (unlinked Mach-O ARM64 assembly only).' },
        includeCallSites: { type: 'boolean', description: 'Include up to 64 checked call operands in partial IDA results (default: false).' },
        maxLines: { type: 'integer', minimum: 1, maximum: 4000, description: 'Maximum output lines (default: 400).' },
      },
    },
  },
  {
    name: 'get_xrefs',
    description: 'Get incoming/outgoing callgraph xrefs and structural hints for a function or address.',
    inputSchema: {
      type: 'object',
      properties: {
        address: { type: 'string', description: 'Target address (hex or decimal).' },
        name: { type: 'string', description: 'Target symbol/function name (used when address is omitted).' },
        path: { type: 'string', description: 'Optional binary path; defaults to the most recently active open binary.' },
        direction: { type: 'string', enum: ['both', 'to', 'from'], description: 'Xref direction (default: both).' },
        limit: { type: 'integer', minimum: 1, maximum: 500, description: 'Maximum xrefs per direction (default: 100).' },
      },
    },
  },
  {
    name: 'find_paths',
    description: 'Find shortest simple callgraph paths between two functions with bounded node expansion.',
    inputSchema: {
      type: 'object',
      properties: {
        from: { type: 'string', description: 'Source function address (hex/decimal) or symbol name.' },
        to: { type: 'string', description: 'Destination function address (hex/decimal) or symbol name.' },
        path: { type: 'string', description: 'Optional binary path; defaults to the most recently active open binary.' },
        maxDepth: { type: 'integer', minimum: 1, maximum: 20, description: 'Maximum call hops (default: 8).' },
        maxPaths: { type: 'integer', minimum: 1, maximum: 20, description: 'Maximum simple paths to return (default: 5).' },
        maxExpandedNodes: { type: 'integer', minimum: 1, maximum: 10000, description: 'Maximum BFS node expansions (default: 10000).' },
      },
      required: ['from', 'to'],
    },
  },
]);

/* ── Address & Formatting Helpers ───────────────────────────── */

function toBigIntOrNull(value) {
  if (typeof value === 'bigint') return value >= 0n ? value : null;
  if (typeof value === 'number') {
    if (!Number.isSafeInteger(value) || value < 0) return null;
    return BigInt(value);
  }
  if (typeof value === 'string') {
    const trimmed = value.trim();
    if (!trimmed) return null;
    if (/^0x[0-9a-f]+$/i.test(trimmed)) {
      try { return BigInt(trimmed); } catch { return null; }
    }
    if (/^\d+$/.test(trimmed)) {
      try { return BigInt(trimmed); } catch { return null; }
    }
  }
  return null;
}

function formatHex(addr) {
  if (addr == null) return null;
  const bi = typeof addr === 'bigint' ? addr : toBigIntOrNull(addr);
  if (bi == null) return null;
  return `0x${bi.toString(16)}`;
}

function clampInt(val, fallback, min, max) {
  const n = Number(val);
  if (!Number.isFinite(n)) return fallback;
  return Math.max(min, Math.min(max, Math.trunc(n)));
}

function safeFileSlice(bytes, fileOffset, fileSize) {
  const off = Number(fileOffset ?? 0);
  const sz = Number(fileSize ?? 0);
  if (!Number.isSafeInteger(off) || !Number.isSafeInteger(sz) || off < 0 || sz <= 0 || off >= bytes.length) {
    return null;
  }
  const end = Math.min(bytes.length, off + sz);
  if (end <= off) return null;
  return bytes.subarray(off, end);
}

function createBinaryFileObject(bytes, fileName) {
  const FileCtor = typeof NodeBufferFile === 'function'
    ? NodeBufferFile
    : (typeof globalThis.File === 'function' ? globalThis.File : null);
  if (FileCtor) {
    return new FileCtor([bytes], fileName);
  }
  return Object.assign(new Blob([bytes]), {
    name: fileName,
    lastModified: Date.now(),
  });
}

/* ── Unwrap decompiler result into plain pseudo-C text ──────── */

// REG-MCP-CANONICAL-ENTRY-NAME: the legacy emitter may print sub_21012C
// for the address whose MCP name is sub_21012c. Both C renderers can also
// spell _start as start. Only alter the address-proven IDA entry signature,
// never the raw text or any unbound reference.
export function projectMcpEntryName(code, lines, addr, name) {
  if (typeof name !== 'string' || !Array.isArray(lines)) return code;
  const synthetic = 'sub_' + addr.toString(16);
  const isSynthetic = name.toLowerCase() === synthetic;
  if (!isSynthetic && name !== '_start') return code;

  const signatureLines = lines.filter((line) => line?.kind === 'sig' && toBigIntOrNull(line.addr) === addr);
  if (signatureLines.length !== 1 || typeof signatureLines[0].text !== 'string') return code;
  const signature = signatureLines[0].text.trim();
  const sig = /^(?:[A-Za-z_]\w*[ \t]+|\*[ \t]*)+([A-Za-z_]\w*)[ \t]*\(/.exec(signature);
  if (!sig) return code;
  const rendered = sig[1];
  if (rendered === name || (isSynthetic ? rendered.toLowerCase() !== synthetic : rendered !== 'start')) return code;

  // The display projection cannot safely rename a recursive call, another
  // symbol, or a conflicting macro. A lookalike in a comment or literal can
  // also block the change; neither is ever edited.
  const tokens = code.match(/\b[A-Za-z_]\w*\b/g) ?? [];
  if (tokens.includes(name) || tokens.filter((token) => token === rendered).length !== 1) return code;
  const source = code.split('\n');
  const at = source.findIndex((line) => line.trim() === signature);
  if (at < 0) return code;
  source[at] = source[at].replace(new RegExp('\\b' + rendered + '(?=[ \\t]*\\()'), name);
  return source.join('\n');
}

// The index can omit a tail B, notably from a stripped, provisional
// function. Only use a complete instruction in the mapped text of the
// caller. A sub_ token alone is never target evidence (#10101).
function elfWord(session, pc) {
  const { image, bytes } = session;
  if (image?.format !== 'elf' || image.arch !== 'arm64' || image.endian !== 'little' ||
      !bytes || typeof pc !== 'bigint' || (pc & 3n)) return null;
  const sections = image.sections.filter(s => s.perms.execute && pc >= s.address &&
    pc + 4n <= s.address + s.fileSize && pc + 4n <= s.address + s.size);
  if (sections.length !== 1 || image.isDataInCode?.(pc)) return null;
  const [s] = sections;
  const off = s.fileOffset + pc - s.address;
  if (off < 0n || off + 4n > BigInt(bytes.length)) return null;
  return new DataView(bytes.buffer, bytes.byteOffset + Number(off), 4).getUint32(0, true);
}

function directTarget(session, site) {
  const w = elfWord(session, site);
  return w != null && (w & 0x7c000000) === 0x14000000
    ? site + BigInt((w << 6) >> 6) * 4n : null;
}

// REG-MCP-PARTIAL-CALLS (#10104). An analysis window can contain the next
// function's BL. Require a proven end, including a later CFG proof. Merge
// unlinked BL #0 names with ordinary BL/BLR sites, never synthetic targets.
// See tests/hex-ida-mcp.test.mjs and tests/reg-macho-object-branch26.test.mjs.
export function collectPartialCallSites(value, addr, upperBound, relocs, symbolic, symbols = null) {
  const model = value?.model;
  const end = value?.endAddress;
  if (value?.completeness?.complete !== true || value.startAddress !== addr ||
      typeof end !== 'bigint' || end <= addr || end > upperBound || end - addr > 16384n ||
      !model || model.truncated || model.startAddress !== addr || !model.instructions?.length ||
      model.instructions.length > 4096 || !Array.isArray(relocs) || relocs.length > 65536) return null;
  const sites = [];
  const relocated = new Set();
  for (const r of relocs) {
    if (typeof r.address !== 'bigint' || r.address < addr || r.address + 4n > end) continue;
    if (relocated.has(r.address)) return null;
    relocated.add(r.address);
    if (symbolic && r.type === 2 && r.undefinedImport && /^_[A-Za-z_]\w{0,126}$/.test(r.symbol)) {
      sites.push({ address:formatHex(r.address), symbol:r.symbol });
    } else if (r.type === 2 && !r.undefinedImport && r.extern === true && r.pcrel === true && r.length === 2 &&
        typeof r.localTarget === 'bigint' && r.localTarget > 0n && !(r.localTarget & 3n) &&
        (r.localTarget < addr || r.localTarget >= end) && typeof r.symbol === 'string' &&
        symbols?.nameAt?.(r.localTarget) === r.symbol && symbols?.functionAt?.(r.localTarget)?.start === r.localTarget) {
      // #10104: BL #0 to a known local symbol can coexist with _malloc.
      // Retain its checked section address and count both against the cap.
      sites.push({ address:formatHex(r.address), symbol:r.symbol, mnemonic:'bl', target:formatHex(r.localTarget) });
    }
    if (sites.length > 64) return null;
  }
  for (const ins of model.instructions) {
    const pc = ins.address;
    if (typeof pc !== 'bigint' || pc < addr || pc + 4n > end || relocated.has(pc) ||
        ins.data || ins.unknownMnemonic || ins.parseError || !Number.isInteger(ins.word)) continue;
    const w = ins.word >>> 0;
    if (ins.isCall && ((w & 0xfffffc1f) >>> 0) === 0xd63f0000 && ((w >>> 5) & 31) < 31) {
      sites.push({ address:formatHex(pc), mnemonic:'blr', register:'x' + ((w >>> 5) & 31) });
    } else if ((w >>> 26) === 0x25 || (w >>> 26) === 0x05) {
      const target = pc + BigInt((w << 6) >> 6) * 4n;
      const tail = (w >>> 26) === 0x05;
      if (target !== ins.callTarget || target < 0n || target > 0xffffffffffffffffn ||
          (!tail && !ins.isCall) || (tail && target >= addr && target < end)) continue;
      sites.push({ address:formatHex(pc), mnemonic:tail ? 'b' : 'bl', target:formatHex(target) });
    }
    if (sites.length > 64) return null;
  }
  return sites.length ? sites.sort((a, b) => Number(BigInt(a.address) - BigInt(b.address))) : null;
}

// REG-DARWIN-PRINTF-PAIR (#10101). Darwin passes printf varargs at SP,
// rather than X1/X2. Only join two exact, already symbolized imports
// if the original object saves X0 in a nonvolatile register and places
// that register and the strlen result in the first two 8-byte slots.
function darwinPrintPair(code, lines, app, session, addr) {
  const pair = /^( +)strlen\(a1\);\n\1printf\(("[^"%\n]*%s[^"%\n]*%([du])[^"%\n]*") \/\* , varargs unknown \*\/\);$/gm;
  const matches = [...code.matchAll(pair)];
  if (matches.length !== 1 || !Array.isArray(lines)) return code;
  const [original, indent, format, conv] = matches[0];
  const len = lines.filter(l => l.kind === 'stmt' && /\bstrlen\(/.test(l.text));
  const print = lines.filter(l => l.kind === 'stmt' && l.text.includes('printf(' + format));
  if (len.length !== 1 || print.length !== 1) return code;
  const pc = toBigIntOrNull(len[0].addr);
  const range = app.validatedFunctionRange(addr);
  if (pc == null || toBigIntOrNull(print[0].addr) !== pc + 16n || !range.ok ||
      range.start !== addr || pc-4n < addr || pc+20n > range.end) return code;
  const relocs = app.currentSlice()?.info?.relocations;
  if (!relocs?.some(r => r.undefinedImport && r.address === pc && r.symbol === '_strlen') ||
      !relocs.some(r => r.undefinedImport && r.address === pc+16n && r.symbol === '_printf') ||
      !relocs.some(r => r.type === 3 && r.address === pc+8n && r.stringTarget != null)) return code;
  const { region } = range;
  const start = region.fileOffset + pc - 4n - region.vmAddr;
  const bytes = session.bytes;
  if (start < 0n || start+24n > BigInt(bytes.length)) return code;
  const view = new DataView(bytes.buffer, bytes.byteOffset + Number(start), 24);
  const mov = view.getUint32(0, true);
  const saved = mov & 31;
  if (saved < 19 || saved > 28 || mov !== 0xaa0003e0 + saved ||
      view.getUint32(8, true) !== 0xa90003e0 + saved ||
      view.getUint32(12, true) !== 0x90000000 || view.getUint32(16, true) !== 0x91000000) return code;
  const type = conv === 'd' ? 'int' : 'unsigned int';
  return code.replace(original, () => indent + 'printf(' + format + ', a1, (' + type + ')strlen(a1));');
}

// REG-ELF-BL-PAIR (#10101). The first call's X0 reaches the next
// instruction, not the stale immediate that was passed to the first BL.
async function displayCallPairs(code, lines, session, query, snapshot) {
  if (!code.includes('/* arguments unknown */') || !Array.isArray(lines)) return code;
  const source = code.split('\n');
  if (source.length !== lines.length) return code;
  let checked = 0;
  for (let i = 1; i < lines.length && checked < 4; ++i) {
    const next = /^( +)(\w+)\(\/\* arguments unknown \*\/\);$/.exec(source[i]);
    if (!next || lines[i].kind !== 'stmt' || lines[i-1].kind !== 'stmt') continue;
    const first = /^( +)(\w+)\((\w+)\);$/.exec(source[i-1]);
    const site = toBigIntOrNull(lines[i].addr);
    if (!first || first[1] !== next[1] || site == null || toBigIntOrNull(lines[i-1].addr) !== site-4n) continue;
    const targets = [site-4n,site].map(pc => elfWord(session, pc) >>> 26 === 0x25 ? directTarget(session, pc) : null);
    if (targets.some((t, k) => !t || session.nameByAddr.get(t) !== (k ? next[2] : first[2]) ||
        !session.functions.some(f => f.start === t && f.size <= 1024))) continue;
    ++checked;
    const [out, input] = await Promise.all(targets.map(async t => (await query.function(snapshot,t))?.value?.model));
    if (!out || !input || out.truncated || input.truncated || out.startAddress !== targets[0] ||
        input.startAddress !== targets[1] || input.argRegs?.length !== 1 || input.argRegs[0] !== 0 ||
        !hasOnlyLocalStackAccess(input.instructions) ||
        out.facts?.setsReturnValue !== true || out.instructions.some(x => x.isCall || x.unknownMnemonic) ||
        input.instructions.some(x => x.unknownMnemonic || x.reads?.some(r => /^v[0-7]$/.test(r)))) continue;
    // A write on just one path is insufficient. Require a final X0
    // definition on every RET, allowing only ADD SP,SP,#imm in between.
    const exits = out.instructions.filter(x => x.isReturn);
    if (!exits.length || exits.some(ret => {
      let j = out.instructions.indexOf(ret) - 1;
      if (((out.instructions[j]?.word & 0xffc003ff) >>> 0) === 0x910003ff) --j;
      return !out.instructions[j]?.writes?.includes('x0');
    })) continue;
    source[i-1] = '';
    source[i] = next[1] + next[2] + '(' + first[2] + '(' + first[3] + '));';
  }
  return source.join('\n');
}

// Unoptimized C commonly spills both the pointer and the byte index.
// Prove a disjoint, initialized pair of private slots, a unit-stride loop,
// and no further use of the input or spill on the only exit.
function isSpilledByteScan(insns) {
  if (!hasOnlyLocalStackAccess(insns)) return false;
  const w = insns.map(i => i.word >>> 0);
  const [sub, save, zero] = w;
  const matches = (word, mask, form) => ((word & mask) >>> 0) === form;
  if (!matches(sub, 0xffc003ff, 0xd10003ff) ||
      !matches(save, 0xffc003ff, 0xf90003e0) || // STR X0,[SP,#ptr]
      !matches(zero, 0xffc003ff, 0xb90003ff)) return false; // STR WZR,[SP,#idx]
  const slot = word => (word >>> 10) & 4095;
  const ptr = slot(save) * 8, idx = slot(zero) * 4;
  if (ptr < idx + 4 && idx < ptr + 8) return false;
  const first = w[3] === 0x14000001 ? 4 : 3; // optional B to next instruction
  if (w.length < first + 11) return false;
  const p = w[first] & 31, n = w[first+1] & 31;
  if (p === n || p < 1 || n < 1 || p > 17 || n > 17 ||
      w[first] !== 0xf94003e0 + slot(save) * 1024 + p ||
      w[first+1] !== 0xb98003e0 + slot(zero) * 1024 + n ||
      w[first+2] !== 0x8b000000 + (n << 16) + (p << 5) + p ||
      w[first+3] !== 0x39400000 + (p << 5) + p) return false; // LDRB Wp,[Xp]
  const step = first + (w[first+5] === 0x14000001 ? 6 : 5);
  const exit = step + 4, counter = w[step] & 31;
  const reload = 0xb94003e0 + slot(zero) * 1024;
  if (counter < 1 || counter > 17 ||
      w[first+4] !== 0x34000000 + ((exit - first - 4) << 5) + p || // CBZ Wp, exit
      w[step] !== reload + counter ||
      w[step+1] !== 0x11000400 + (counter << 5) + counter ||
      w[step+2] !== zero - 31 + counter ||
      w[step+3] !== 0x14000000 + ((first - step - 3) & 0x03ffffff)) return false;
  if (w.length < exit + 3 || w.at(-3) !== reload || w.at(-1) !== 0xd65f03c0) return false;
  for (let i = exit; i < w.length - 3; ++i) {
    const ins = insns[i];
    if (ins.isBranch || ins.isReturn || !Array.isArray(ins.reads) || ins.reads.includes('x0')) return false;
    if ((ins.reads.includes('sp') || ins.memory?.stack) && ((w[i] & ~31) >>> 0) !== reload) return false;
  }
  return true;
}

// REG-MCP-ELF-STRING-DISPLAY: admit a unit-stride, zero-terminated
// byte scan only. The input pointer is copied once, then X0 is overwritten.
// The exit must return or kill the only pointer copy before any other use.
export function isBoundedByteScan(insns) {
  if (insns.length < 6 || insns.some(i => i.data || i.parseError || i.unknownMnemonic ||
      i.isCall || !Number.isInteger(i.word))) return false;
  if (((insns[0].word & 0xffc003ff) >>> 0) === 0xd10003ff) return isSpilledByteScan(insns);
  const [copy, init, load, step, test] = insns.map(i => i.word >>> 0);
  const pointer = copy & 31, byte = load & 31;
  if (!pointer || !byte || byte === pointer || pointer === 31 || byte === 31 ||
      ((copy & 0xffffffe0) >>> 0) !== 0xaa0003e0 || // MOV Xp, X0
      (init !== 0x52800000 && init !== 0x12800000) || // MOV W0, #0 / #-1
      load !== 0x38401400 + (pointer << 5) + byte || // LDRB Wb,[Xp],#1
      step !== 0x11000400 || test !== 0x35ffffc0 + byte) return false; // CBNZ Wb, -8
  const reg = 'x' + pointer;
  let live = true;
  for (const ins of insns.slice(5)) {
    if (ins.word === 0xd65f03c0) return ins === insns.at(-1) && pointer !== 30;
    if (ins.isBranch || ins.isReturn || !Array.isArray(ins.reads)) return false;
    if (live && ins.reads.includes(reg)) return false;
    if (((ins.word & 0x9f00001f) >>> 0) === 0x90000000 + pointer) live = false; // ADRP
  }
  return false;
}

// A single byte read is not a C-string consumer (REG-MCP-ELF-STRING-DISPLAY).
// Require a direct target with one GP input and a byte-tested loop. Preserve
// the exact source address alongside the literal in this display view.
async function stringConsumers(session, query, snapshot, lines) {
  const names = new Set();
  if (session.image.format !== 'elf' || session.image.metadata.type !== 2) return names;
  let checked = 0;
  for (const row of lines ?? []) {
    if (row.kind !== 'stmt' || !row.text.includes('unk_')) continue;
    const call = /^\s*(?:return\s+|\w+\s*=\s*)?(\w+)\(unk_[\da-fA-F]+\);$/.exec(row.text);
    if (!call) continue;
    const site = toBigIntOrNull(row.addr);
    if (site == null) continue;
    let target = directTarget(session, site);
    // O0 may attach the folded call to STUR W0,[X29,#disp] after BL.
    if (!target && ((elfWord(session, site) & 0xffe00fff) >>> 0) === 0xb80003a0 &&
        elfWord(session, site - 4n) >>> 26 === 0x25) target = directTarget(session, site - 4n);
    const name = session.nameByAddr.get(target);
    if (!name || (name !== call[1] && !(name === call[1].toLowerCase() && name === 'sub_'+target.toString(16)))) continue;
    const fn = session.functions.find(f => f.start === target);
    if (!fn || fn.size > 1024) continue;
    if (++checked > 8) break;
    const m = (await query.function(snapshot, target))?.value?.model;
    if (m?.startAddress !== target || m.truncated || m.argRegs?.length !== 1 || m.argRegs[0] !== 0) continue;
    if (m.instructions?.length * 4 === fn.size && isBoundedByteScan(m.instructions)) names.add(name);
    if (names.size >= 8) break;
  }
  return names;
}

// REG-MCP-DIRECT-CALL-DISPLAY-NAMES: at 0x401004 the stripped ELF calls
// 0x40101c, but the printed sub_40101C doesn't match its catalogue name.
// Only case-fold address-proven IDA calls and their generated declarations.
export function projectMcpDirectCallNames(code, lines, entry, session, callSitesTo) {
  const image = session.image;
  if (!Array.isArray(lines) || typeof callSitesTo !== 'function' || image?.format !== 'elf' || image.arch !== 'arm64'
      || (image.metadata?.type !== 2 && image.metadata?.type !== 3)) return code;
  const nameToken = /\bsub_[0-9A-Fa-f]{1,16}\b/g;
  const byName = new Map();
  for (const [rendered] of code.matchAll(nameToken)) {
    const lower = rendered.toLowerCase();
    if (byName.has(lower) || rendered === lower) continue;
    const target = BigInt('0x' + lower.slice(4));
    if (target !== entry && session.nameByAddr.get(target) === lower
        && (session.calleesByAddr.get(entry)?.has(target) || session.bytes instanceof Uint8Array)) {
      byName.set(lower, { rendered, target, rows: [], sites: new Set(), calls: 0, nested: 0, prototypes: 0 });
    }
  }
  if (!byName.size) return code;
  const reject = (name) => {
    if (typeof name === 'string') byName.delete(name.replace(/^_+/, '').toLowerCase());
  };
  for (const symbol of session.symbols) {
    reject(symbol.name);
    reject(symbol.demangled);
  }
  for (const [address, name] of session.nameByAddr) {
    // Entries other than this target might supply the same authored spelling.
    if (typeof name === 'string' && byName.get(name.toLowerCase())?.target === address) continue;
    reject(name);
  }
  if (!byName.size) return code;

  // Do not interpret pseudo-C rows containing multi-line lexical regions;
  // all remaining occurrences, even literal/alias lookalikes, must account
  // for themselves as the known call operand or its generated prototype.
  if (/\\\r?\n/.test(code) || [...code.matchAll(/\/\*[\s\S]*?(?:\*\/|$)/g)]
      .some(([comment]) => comment.includes('\n') || !comment.endsWith('*/'))) return code;
  const source = code.split('\n');
  if (source.length !== lines.length || source.some((line, i) => line.trim() !== lines[i]?.text?.trim())) return code;
  for (const [i, line] of lines.entries()) {
    const t = line.text.trim();
    const syntax = line.kind === 'stmt'
      ? /^(?:(?:return\s+|[A-Za-z_]\w*\s*=\s*))?(sub_[0-9A-Fa-f]{1,16})\s*\(/.exec(t)
      : line.kind === 'decl' && line.indent === 0
        ? /^(?:extern )?\w+\s+(sub_[0-9A-Fa-f]{1,16})\s*\((?:__HEX_ANY_ARGS)?\);$/.exec(t)
        : null;
    for (const [name] of t.matchAll(nameToken)) {
      const lower = name.toLowerCase(), item = byName.get(lower);
      if (!item) continue;
      // REG-DISPLAY-FOLD: f(sub_40101C(g(a1))) is one row for three BL sites, so
      // the row's address cannot name this call. Require its own BL instead.
      const nested = line.kind === 'stmt' && syntax?.[1] !== name && !/["'\\]|\/[*/]/.test(t)
        && new RegExp('[(,]\\s*(?:\\([\\w *]+\\))*' + name + '\\(').test(t);
      if (name !== item.rendered || (syntax?.[1] !== name && !nested)
          || item.rows.at(-1) === i) { byName.delete(lower); continue; }
      if (nested) {
        const sites = callSitesTo(item.target).filter((edge) => edge.caller === entry);
        item.nested++;
        for (const edge of sites) item.sites.add(edge.site);
        item.calls++;
      } else if (line.kind === 'stmt') {
        const site = toBigIntOrNull(line.addr);
        if (site == null) { byName.delete(lower); continue; }
        item.provenSites ??= new Set(callSitesTo(item.target)
          .filter((edge) => edge.caller === entry).map((edge) => edge.site));
        if (!item.provenSites.has(site)) {
          const caller = session.functions?.find(fn => fn.start === entry);
          if (!caller || site < entry || site >= caller.end || directTarget(session, site) !== item.target) {
            byName.delete(lower);
            continue;
          }
        }
        item.sites.add(site);
        item.calls++;
      } else if (++item.prototypes > 1) {
        byName.delete(lower);
        continue;
      }
      item.rows.push(i);
    }
  }
  for (const [lower, item] of byName) {
    // A nested call has no address of its own, so direct and nested calls
    // together need one BL site each.
    if (item.calls === 0 || (item.nested && item.calls > item.sites.size)) continue;
    const token = new RegExp('\\b' + item.rendered + '\\b');
    for (const i of item.rows) source[i] = source[i].replace(token, lower);
  }
  return source.join('\n');
}

export function mcpIdaDisplayApplied(rawCode, entryDisplay, styled) {
  return Boolean(styled.applied || entryDisplay !== rawCode || styled.code !== rawCode);
}

export function unwrapDecompileValue(decValue) {
  if (decValue == null) return null;
  if (typeof decValue === 'string') return decValue;
  if (typeof decValue !== 'object') return String(decValue);
  if (typeof decValue.code === 'string') return decValue.code;
  if (typeof decValue.text === 'string') return decValue.text;
  if (typeof decValue.pseudoC === 'string') return decValue.pseudoC;
  if (Array.isArray(decValue.lines)) {
    const out = [];
    for (const line of decValue.lines) {
      if (typeof line === 'string') {
        out.push(line);
      } else if (line && typeof line === 'object') {
        const indent = Number.isFinite(line.indent) ? Math.max(0, Math.trunc(line.indent)) : 0;
        const body = typeof line.text === 'string'
          ? line.text
          : (typeof line.code === 'string' ? line.code : '');
        out.push(`${'    '.repeat(indent)}${body}`);
      }
    }
    return out.join('\n');
  }
  return null;
}

/* ── Lightweight ARM64 direct callgraph builder ─────────────── */

export function buildArm64DirectCallgraph(codeBytes, textVa, functions, { base = null, declaredOnly = false, callsComplete = false, skipSite = null } = {}) {
  if (!functions.length) return null;
  if (!(codeBytes instanceof Uint8Array) || codeBytes.length < 4 || textVa == null) return base;
  // REG-MCP-AARCH64-ELF-NODE-CAP: a complete scan can still have a truncated
  // graph projection. Only suppress raw BL fallback when every catalogued
  // function fits the projection as well (without lifting either budget).
  const branchesOnly = callsComplete === true && base?.numNodes === functions.length
    && base?.nodes?.length === functions.length;
  const nodeByAddr = new Map();
  const nodes = [];
  for (const fn of functions) {
    if (!nodeByAddr.has(fn.start)) {
      nodeByAddr.set(fn.start, { index: nodes.length, provisional: fn.provisional });
      nodes.push(fn.start);
    }
  }
  const dv = new DataView(codeBytes.buffer, codeBytes.byteOffset, codeBytes.byteLength);
  const codeEnd = textVa + BigInt(codeBytes.length);
  const edgeSrcList = [];
  const edgeDstList = [];
  const seenEdges = new Set();
  const addEdge = (src, dst) => {
    const srcIdx = nodeByAddr.get(src)?.index, dstIdx = nodeByAddr.get(dst)?.index;
    if (srcIdx === undefined || dstIdx === undefined) return;
    const key = `${srcIdx}:${dstIdx}`;
    if (seenEdges.has(key)) return;
    seenEdges.add(key);
    edgeSrcList.push(srcIdx);
    edgeDstList.push(dstIdx);
  };
  if (base?.nodes) {
    for (let i = 0; i < base.edgeSrc.length; i++) {
      addEdge(base.nodes[base.edgeSrc[i]], base.nodes[base.edgeDst[i]]);
    }
  }

  for (let fi = 0; fi < functions.length; fi++) {
    const fn = functions[fi];
    // REG-MCP-AARCH64-ELF-SYMBOLS: the current program index has direct BL
    // rows but does not include B edges to independently known functions.
    // A conditional return can place two such branches within one declared
    // function. Scan only non-overlapping declared extents and disregard
    // targets inside the source, provisional targets and mapped data.
    if ((declaredOnly && (!fn.declaredEnd || fn.provisional)) || fn.start < textVa || fn.start >= codeEnd) continue;
    const fnEnd = fn.end > fn.start ? (fn.end < codeEnd ? fn.end : codeEnd) : codeEnd;
    if (declaredOnly && (fnEnd !== fn.end || (fn.start & 3n) !== 0n || (functions[fi + 1]?.start ?? fnEnd) < fnEnd)) continue;
    const startOff = Number(fn.start - textVa);
    const endOff = Number(fnEnd - textVa);
    if (!Number.isSafeInteger(startOff) || !Number.isSafeInteger(endOff) || startOff < 0 || endOff <= startOff) continue;

    for (let off = startOff; off + 4 <= endOff; off += 4) {
      const word = dv.getUint32(off, true);
      const op = (word >>> 26) & 0x3f;
      if (op !== 0x05 && (branchesOnly || op !== 0x25)) continue; // B or, on legacy inputs, BL
      const pc = textVa + BigInt(off);
      if (skipSite?.(pc)) continue;
      const target = pc + BigInt((word << 6) >> 6) * 4n;
      if (op === 0x05 && target >= fn.start && target < fnEnd) continue; // intra-function B
      if (declaredOnly && nodeByAddr.get(target)?.provisional) continue;
      addEdge(fn.start, target);
    }
  }

  return {
    numNodes: nodes.length,
    nodes,
    edgeSrc: Uint32Array.from(edgeSrcList),
    edgeDst: Uint32Array.from(edgeDstList),
  };
}

/* ── SDK / Noise Filtering for Class Tree ───────────────────── */

function isConfidentVendorHit(hit, candidate) {
  if (!hit || hit.via === 'cluster' || hit.confidence === 'low') return false;
  if (hit.via === 'prefix' && typeof hit.prefix === 'string' && typeof candidate === 'string') {
    const stripped = candidate.replace(/^_+/, '');
    if (stripped.startsWith(hit.prefix)) {
      const rest = stripped.slice(hit.prefix.length);
      if (!/^[A-Z][a-z]/.test(rest)) return false;
    }
  }
  return true;
}

function isVendorFolderNode(node, learned) {
  if (!node || typeof node !== 'object') return false;
  const label = typeof node.label === 'string' ? node.label.trim() : '';
  const fullPath = typeof node.fullPath === 'string' ? node.fullPath.trim() : '';
  const segs = fullPath ? fullPath.split(/\/|::/).map((s) => s.trim()).filter(Boolean) : [];
  const rootSeg = segs.length > 0
    ? (segs[0] === 'ObjC' && segs.length > 1 ? segs[1] : segs[0])
    : label;
  if (!rootSeg) return false;
  if (isConfidentVendorHit(vendorOf(rootSeg, learned), rootSeg)) return true;
  if (!rootSeg.includes('::') && !rootSeg.includes('/')) {
    const nsCandidate = `${rootSeg}::`;
    if (isConfidentVendorHit(vendorOf(nsCandidate, learned), nsCandidate)) return true;
  }
  return false;
}

function isNoiseFolderNode(node) {
  if (!node) return true;
  const id = String(node.id || '').toLowerCase();
  const label = String(node.label || '').toLowerCase();
  const kind = String(node.kind || '').toLowerCase();
  return kind === 'unclassified'
    || id === 'unclassified'
    || id === '__unclassified__'
    || label === 'unclassified'
    || label === '__unclassified__';
}

/* ── Stdio Frame Decoder (Content-Length + NDJSON, 4 MiB cap) ─ */

export class StdioFrameDecoder {
  constructor({ maxFrameBytes = MAX_FRAME_BYTES, onMessage, onError } = {}) {
    this.maxFrameBytes = maxFrameBytes;
    this.onMessage = onMessage || (() => {});
    this.onError = onError || (() => {});
    this.buffer = Buffer.alloc(0);
    this.mode = null; // 'content-length' | 'ndjson'
    this.skipBytes = 0;
    this.skipUntilNewline = false;
  }

  push(chunk) {
    const incoming = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk, 'utf8');
    if (incoming.length === 0) return;

    let work = incoming;

    // Drain oversized Content-Length body bytes without allocating them
    if (this.skipBytes > 0) {
      if (work.length < this.skipBytes) {
        this.skipBytes -= work.length;
        return;
      }
      work = work.subarray(this.skipBytes);
      this.skipBytes = 0;
      if (work.length === 0) return;
    }

    // Drain oversized NDJSON line until newline
    if (this.skipUntilNewline) {
      const nl = work.indexOf(0x0a);
      if (nl < 0) return;
      work = work.subarray(nl + 1);
      this.skipUntilNewline = false;
      if (work.length === 0) return;
    }

    this.buffer = this.buffer.length > 0 ? Buffer.concat([this.buffer, work]) : work;
    this._drain();
  }

  _drain() {
    while (this.buffer.length > 0) {
      // Skip leading blank CR/LF before a new frame
      let trimStart = 0;
      while (trimStart < this.buffer.length && (this.buffer[trimStart] === 0x0d || this.buffer[trimStart] === 0x0a)) {
        trimStart++;
      }
      if (trimStart > 0) {
        this.buffer = this.buffer.subarray(trimStart);
        if (this.buffer.length === 0) return;
      }

      const firstByte = this.buffer[0];
      if (firstByte === 0x7b || firstByte === 0x5b) {
        // NDJSON line-delimited JSON
        const nl = this.buffer.indexOf(0x0a);
        if (nl < 0) {
          if (this.buffer.length > this.maxFrameBytes) {
            this.buffer = Buffer.alloc(0);
            this.skipUntilNewline = true;
            this.mode = this.mode || 'ndjson';
            this.onError({
              code: -32600,
              message: `Frame exceeds maximum size of ${this.maxFrameBytes} bytes`,
              mode: 'ndjson',
            });
          }
          return;
        }
        const lineBuf = this.buffer.subarray(0, nl);
        this.buffer = this.buffer.subarray(nl + 1);
        this.mode = 'ndjson';
        if (lineBuf.length > this.maxFrameBytes) {
          this.onError({
            code: -32600,
            message: `Frame exceeds maximum size of ${this.maxFrameBytes} bytes`,
            mode: 'ndjson',
          });
          continue;
        }
        const text = lineBuf.toString('utf8').trim();
        if (!text) continue;
        try {
          const parsed = JSON.parse(text);
          this.onMessage(parsed, 'ndjson');
        } catch {
          this.onError({ code: -32700, message: 'Parse error: invalid JSON', mode: 'ndjson' });
        }
        continue;
      }

      // Content-Length framed JSON-RPC (choose earliest separator so LF-only frames before CRLF frames are never skipped)
      const crlfIdx = this.buffer.indexOf('\r\n\r\n');
      const lfIdx = this.buffer.indexOf('\n\n');
      let sepIdx = -1;
      let sepLen = 4;
      if (crlfIdx >= 0 && (lfIdx < 0 || crlfIdx <= lfIdx)) {
        sepIdx = crlfIdx;
        sepLen = 4;
      } else if (lfIdx >= 0) {
        sepIdx = lfIdx;
        sepLen = 2;
      }
      if (sepIdx < 0) {
        if (this.buffer.length > MAX_HEADER_BYTES) {
          // Resync past corrupt header
          const nl = this.buffer.indexOf(0x0a);
          this.buffer = nl >= 0 ? this.buffer.subarray(nl + 1) : Buffer.alloc(0);
          this.onError({
            code: -32600,
            message: 'Invalid or oversized header block',
            mode: this.mode || 'content-length',
          });
          continue;
        }
        return;
      }

      const headerText = this.buffer.subarray(0, sepIdx).toString('ascii');
      const bodyStart = sepIdx + sepLen;
      const match = /^Content-Length:\s*(\d+)\s*$/im.exec(headerText);
      if (!match) {
        this.buffer = this.buffer.subarray(bodyStart);
        this.onError({
          code: -32600,
          message: 'Missing or invalid Content-Length header',
          mode: this.mode || 'content-length',
        });
        continue;
      }

      const contentLength = Number(match[1]);
      this.mode = 'content-length';
      if (!Number.isSafeInteger(contentLength) || contentLength < 0) {
        this.buffer = this.buffer.subarray(bodyStart);
        this.onError({
          code: -32600,
          message: 'Invalid Content-Length value',
          mode: 'content-length',
        });
        continue;
      }

      if (contentLength > this.maxFrameBytes) {
        const remainingInBuf = this.buffer.length - bodyStart;
        if (remainingInBuf >= contentLength) {
          this.buffer = this.buffer.subarray(bodyStart + contentLength);
        } else {
          this.skipBytes = contentLength - remainingInBuf;
          this.buffer = Buffer.alloc(0);
        }
        this.onError({
          code: -32600,
          message: `Frame exceeds maximum size of ${this.maxFrameBytes} bytes`,
          mode: 'content-length',
        });
        if (this.skipBytes > 0) return;
        continue;
      }

      if (this.buffer.length < bodyStart + contentLength) {
        return;
      }

      const bodyBuf = this.buffer.subarray(bodyStart, bodyStart + contentLength);
      this.buffer = this.buffer.subarray(bodyStart + contentLength);
      try {
        const parsed = JSON.parse(bodyBuf.toString('utf8'));
        this.onMessage(parsed, 'content-length');
      } catch {
        this.onError({ code: -32700, message: 'Parse error: invalid JSON', mode: 'content-length' });
      }
    }
  }
}

export function encodeFrame(payload, mode = 'content-length') {
  const json = JSON.stringify(payload);
  if (mode === 'ndjson') {
    return Buffer.from(`${json}\n`, 'utf8');
  }
  const byteLen = Buffer.byteLength(json, 'utf8');
  return Buffer.from(`Content-Length: ${byteLen}\r\n\r\n${json}`, 'utf8');
}

/* ── Core MCP Server Factory ────────────────────────────────── */

export function createMcpServer(options = {}) {
  const maxBinaryBytes = clampInt(options.maxBinaryBytes, MAX_BINARY_BYTES, 1024, 512 * 1024 * 1024);
  const maxSessions = clampInt(options.maxSessions, MAX_SESSIONS, 1, 16);
  const rootDirRaw = options.rootDir ? String(options.rootDir) : null;
  let rootDirReal = null;
  if (rootDirRaw) {
    try {
      rootDirReal = fs.realpathSync(path.resolve(rootDirRaw));
    } catch {
      rootDirReal = path.resolve(rootDirRaw);
    }
  }

  /** @type {Map<string, object>} LRU map: oldest entry first, MRU last */
  const sessions = new Map();
  /** @type {Set<Set<McpNodeWorker>>} Worker buckets owned by this server instance */
  const serverWorkerBuckets = new Set();
  let activeSessionKey = null;
  // open can now initialize the product worker. Serialize opens even for
  // direct callers of the factory, not just the already serialized CLI.
  let openQueue = Promise.resolve();
  let closing = false;

  async function resolveAndCheckPath(rawPath) {
    if (typeof rawPath !== 'string' || !rawPath.trim()) {
      throw new Error('path must be a non-empty string');
    }
    const base = rootDirReal || process.cwd();
    const candidate = path.isAbsolute(rawPath)
      ? path.resolve(rawPath)
      : path.resolve(base, rawPath);

    if (rootDirReal) {
      const relBefore = path.relative(rootDirReal, candidate);
      if (relBefore === '..' || relBefore.startsWith('..' + path.sep) || path.isAbsolute(relBefore)) {
        throw new Error(`Access denied: path escapes configured --root (${rootDirReal})`);
      }
    }

    let real;
    try {
      real = await fsRealpath(candidate);
    } catch (err) {
      throw new Error(`File not found or inaccessible: ${rawPath} (${err?.code || err?.message || err})`);
    }

    if (rootDirReal) {
      const relAfter = path.relative(rootDirReal, real);
      if (relAfter === '..' || relAfter.startsWith('..' + path.sep) || path.isAbsolute(relAfter)) {
        throw new Error(`Access denied: resolved symlink escapes configured --root (${rootDirReal})`);
      }
    }
    return real;
  }

  function touchSession(key) {
    const session = sessions.get(key);
    if (!session) return null;
    sessions.delete(key);
    sessions.set(key, session);
    activeSessionKey = key;
    return session;
  }

  async function evictIfNeeded(incomingKey) {
    while (sessions.size >= maxSessions && !sessions.has(incomingKey)) {
      const oldestKey = sessions.keys().next().value;
      const oldest = sessions.get(oldestKey);
      sessions.delete(oldestKey);
      if (activeSessionKey === oldestKey) {
        const remaining = [...sessions.keys()];
        activeSessionKey = remaining.length > 0 ? remaining[remaining.length - 1] : null;
      }
      if (oldest) {
        await oldest.close();
      }
    }
  }

  async function resolveSession(requestedPath) {
    if (requestedPath != null && String(requestedPath).trim() !== '') {
      const real = await resolveAndCheckPath(String(requestedPath));
      const existing = touchSession(real);
      if (!existing) {
        throw new Error(`Binary is not open: ${requestedPath}. Call open_binary first.`);
      }
      return existing;
    }
    if (!activeSessionKey || !sessions.has(activeSessionKey)) {
      throw new Error('No binary is currently open. Call open_binary first.');
    }
    return touchSession(activeSessionKey);
  }

  function resolveAddressInSession(session, addressArg, nameArg) {
    if (addressArg != null && String(addressArg).trim() !== '') {
      const parsed = toBigIntOrNull(addressArg);
      if (parsed == null) {
        const trimmed = typeof addressArg === 'string' ? addressArg.trim() : '';
        const example = /^[0-9a-f]+$/i.test(trimmed) ? ` (e.g. 0x${trimmed})` : '';
        throw new Error(`Invalid address: ${addressArg}. Use a 0x-prefixed hexadecimal address${example} or a non-negative decimal address.`);
      }
      return parsed;
    }
    if (typeof nameArg === 'string' && nameArg.trim() !== '') {
      const needle = nameArg.trim();
      const needleLower = needle.toLowerCase();
      const ambiguousThunk = (starts, count) => {
        const choices = starts.map(formatHex).join(', ');
        return new Error(`Ambiguous linkage thunk ${needle}; use its exact address (${choices}${count > starts.length ? ', …' : ''}).`);
      };
      // Different relocation slots can legitimately expose the same link
      // name (e.g. multiple symbol versions). Do not pick a thunk by order.
      if (needleLower.endsWith('@plt') && session.pltThunksByAddress.size) {
        const same = session.functions.filter((fn) => fn.name.toLowerCase() === needleLower);
        const exact = same.filter((fn) => fn.name === needle);
        const candidates = exact.length ? exact : same;
        if (candidates.length > 1 && candidates.some((fn) => session.pltThunksByAddress.has(fn.start))) {
          throw ambiguousThunk(candidates.slice(0, 4).map((fn) => fn.start), candidates.length);
        }
      }
      // Exact match first (raw or demangled)
      for (const fn of session.functions) {
        if (fn.name === needle || fn.demangled === needle) return fn.start;
      }
      for (const sym of session.symbols) {
        if (sym.address != null && (sym.name === needle || sym.demangled === needle)) return sym.address;
      }
      // Case-insensitive exact match
      for (const fn of session.functions) {
        if ((fn.name && fn.name.toLowerCase() === needleLower) || (fn.demangled && fn.demangled.toLowerCase() === needleLower)) {
          return fn.start;
        }
      }
      for (const sym of session.symbols) {
        if (sym.address != null && ((sym.name && sym.name.toLowerCase() === needleLower) || (sym.demangled && sym.demangled.toLowerCase() === needleLower))) {
          return sym.address;
        }
      }
      // Preserve the ordinary substring order, but an abbreviated name must
      // not bypass the exact-name ambiguity guard for linkage entries.
      const choices = [];
      let matchCount = 0;
      let matchesThunk = false;
      for (const fn of session.functions) {
        if ((fn.name && fn.name.toLowerCase().includes(needleLower)) || (fn.demangled && fn.demangled.toLowerCase().includes(needleLower))) {
          if (!session.pltThunksByAddress.size) return fn.start;
          if (choices.length < 4) choices.push(fn.start);
          matchCount++;
          matchesThunk ||= session.pltThunksByAddress.has(fn.start);
        }
      }
      if (matchesThunk && matchCount > 1) throw ambiguousThunk(choices, matchCount);
      if (choices.length) return choices[0];
      throw new Error(`Symbol or function not found: ${needle}`);
    }
    throw new Error('Either address or name must be provided');
  }

  function nameForAddr(session, addr) {
    if (addr == null) return null;
    return session.nameByAddr.get(addr)
      ?? session.runtime?.app?.symbols?.nameAt?.(addr)
      ?? `sub_${addr.toString(16)}`;
  }

  async function ensureDecompilerRuntime(session) {
    if (session.runtime) return session.runtime;
    if (session.runtimePromise) return session.runtimePromise;

    session.runtimePromise = (async () => {
      installMcpWorkerGlobal();
      const workers = session.workers;
      const fileName = path.basename(session.realPath) || `${session.sha256.slice(0, 12)}.bin`;
      const file = createBinaryFileObject(session.bytes, fileName);

      const runtimeStore = new ArtifactStore({ backend: new MemoryArtifactBackend() });
      const orchestrator = new ArtifactAnalysisOrchestrator({ store: runtimeStore });
      const backend = new Backend({ artifactOrchestrator: orchestrator });

      try {
        const info = await withWorkerOwner(workers, () => backend.open(file));
        await withWorkerOwner(workers, () => backend.ensureBinaryId());
        backend.formatId = info.formatId ?? info.format;

        const sliceIndex = (info.slices || []).findIndex(
          (s) => s?.info?.isArm64 || ARM64_ARCH_RE.test(String(s?.capability?.architecture ?? '')),
        );
        if (sliceIndex < 0) {
          throw new Error(`ARM64 slice unavailable for decompilation (format=${info.formatId ?? info.format ?? 'unknown'})`);
        }
        const slice = info.slices[sliceIndex];

        const app = Object.create(App.prototype);
        app.store = new Store();
        app.backend = backend;
        app.viewer = { setSymbols() {}, clearBlockOverlay() {} };
        app.notes = EMPTY_NOTES;
        app.projectRevision = 0;
        app.sampleOpen = true;
        app.persistAnalysisSession = async () => false;

        app.store.set({
          file,
          fileInfo: info,
          sliceIndex,
          regions: slice.regions,
          architecture: 'arm64',
          capability: slice.capability,
          canDisassemble: slice.capability?.canDisassemble !== false,
          instructionAlignment: 4,
        });

        const analysis = await withWorkerOwner(workers, () => backend.analyze(sliceIndex));
        app.symbols = new SymbolIndex({ ...analysis, regions: slice.regions });
        app.store.set({ currentRegion: app.codeRegion() });
        await withWorkerOwner(workers, () => app.ensureFunctions(app.codeRegion()));
        await withWorkerOwner(workers, () => app.ensureProgram());
        app.analysisQueries = new AnalysisQueryAPI(createAppAnalysisQueryAdapter(app));

        const rt = { app, backend, orchestrator, info, sliceIndex, query: app.analysisQueries };
        session.runtime = rt;
        return rt;
      } catch (err) {
        const owned = new Set(workers);
        for (const w of [backend._legacyWorker, backend._platformWorker, backend._disasmWorker]) {
          if (w) owned.add(w);
        }
        try { backend.dispose(); } catch { /* ignore */ }
        try { await orchestrator.close(); } catch { /* ignore */ }
        await Promise.allSettled([...owned].map((w) => w.terminate?.()));
        workers.clear();
        session.runtimePromise = null;
        throw err;
      }
    })();

    return session.runtimePromise;
  }

  /* ── Tool 1: open_binary ──────────────────────────────────── */

  async function handleOpenBinary(args = {}) {
    const realPath = await resolveAndCheckPath(args.path);
    const st = await fsStat(realPath);
    if (!st.isFile()) {
      throw new Error(`Not a regular file: ${args.path}`);
    }
    if (st.size <= 0) {
      throw new Error(`Binary file is empty: ${args.path}`);
    }
    if (st.size > maxBinaryBytes) {
      throw new Error(`Binary file exceeds maximum size limit (${st.size} > ${maxBinaryBytes} bytes)`);
    }

    const requestedArch = typeof args.arch === 'string' && args.arch.trim() ? args.arch.trim() : null;
    const existing = sessions.get(realPath);
    if (
      existing
      && existing.fileSize === st.size
      && existing.mtimeMs === st.mtimeMs
      && existing.requestedArch === requestedArch
    ) {
      touchSession(realPath);
      return { ...existing.summary, cached: true };
    }
    if (existing) {
      sessions.delete(realPath);
      await existing.close();
    }

    await evictIfNeeded(realPath);

    const rawBuf = await readFile(realPath);
    const bytes = new Uint8Array(rawBuf.buffer, rawBuf.byteOffset, rawBuf.byteLength);
    const sha256 = createHash('sha256').update(bytes).digest('hex');

    const parseOpts = { strings: true, _engine: 'js' };
    if (requestedArch) {
      parseOpts.arch = requestedArch;
    }
    const image = openBinary(bytes, parseOpts);

    const arm64Elf = image.format === 'elf' && image.arch === 'arm64';
    const linkedArm64Elf = arm64Elf && (image.metadata?.type === 2 || image.metadata?.type === 3); // ET_EXEC / ET_DYN
    const bits = Number(image.bits) || 64;
    const ptrSize = bits === 32 ? 4 : 8;
    const sections = Array.isArray(image.sections) ? image.sections : [];
    const segments = Array.isArray(image.segments) ? image.segments : [];

    // Locate primary executable code section using BinaryImage real fields
    const execSections = sections.filter((s) => s?.perms?.execute === true);
    let primaryCodeSec = execSections.find((s) => /^(?:__text|\.text)$/i.test(String(s.name || '')))
      || execSections.reduce((best, s) => (!best || (s.fileSize ?? 0n) > (best.fileSize ?? 0n) ? s : best), null);
    if (!primaryCodeSec) {
      const execSegs = segments.filter((s) => s?.perms?.execute === true);
      primaryCodeSec = execSegs[0] || null;
    }

    const codeBytes = primaryCodeSec
      ? safeFileSlice(bytes, primaryCodeSec.fileOffset, primaryCodeSec.fileSize ?? primaryCodeSec.size)
      : null;
    const textVa = primaryCodeSec ? toBigIntOrNull(primaryCodeSec.address) : null;
    let textLo = null;
    let textHi = null;
    for (const s of (execSections.length ? execSections : (primaryCodeSec ? [primaryCodeSec] : []))) {
      const lo = toBigIntOrNull(s.address);
      const sz = toBigIntOrNull(s.size ?? s.fileSize);
      if (lo != null && sz != null && sz > 0n) {
        const hi = lo + sz;
        if (textLo == null || lo < textLo) textLo = lo;
        if (textHi == null || hi > textHi) textHi = hi;
      }
    }
    if (textLo == null && textVa != null && codeBytes) {
      textLo = textVa;
      textHi = textVa + BigInt(codeBytes.length);
    }

    // Collect non-executable data sections for vtable/const-table/RTTI scans
    const dataSections = [];
    for (const s of sections) {
      if (s?.perms?.execute === true) continue;
      const sliceBytes = safeFileSlice(bytes, s.fileOffset, s.fileSize ?? s.size);
      if (sliceBytes && sliceBytes.length >= 12) {
        dataSections.push({
          name: s.name || s.segment || 'data',
          bytes: sliceBytes,
          va: toBigIntOrNull(s.address),
        });
      }
    }

    // Merge symbols, exports, imports, and function seeds from BinaryImage
    const nameByAddr = new Map();
    const symbolMap = new Map();
    const addSymbolRecord = (raw, defaultKind) => {
      const addr = toBigIntOrNull(raw?.address ?? raw?.addr ?? raw?.start);
      if (addr == null && defaultKind !== 'import') return;
      const name = typeof raw?.name === 'string' && raw.name.trim() ? raw.name.trim() : null;
      const demangled = typeof raw?.demangled === 'string' && raw.demangled.trim() ? raw.demangled.trim() : null;
      const kind = String(raw?.kind || raw?.type || defaultKind || 'symbol');
      if (addr == null && name == null) return;
      const size = addr != null && raw?.size != null && Number.isFinite(Number(raw.size)) ? Number(raw.size) : null;
      if (addr != null && name && !nameByAddr.has(addr)) {
        nameByAddr.set(addr, demangled || name);
      }
      const key = `${addr?.toString(16) ?? 'import'}:${name || ''}`;
      if (!symbolMap.has(key)) {
        symbolMap.set(key, {
          address: addr,
          addrHex: formatHex(addr),
          name: name || `sym_${addr.toString(16)}`,
          ...(demangled ? { demangled } : {}),
          kind,
          ...(size != null ? { size } : {}),
        });
      }
    };

    // ELF mapping markers describe instruction/data spans, not user-callable
    // identities. Keep them on BinaryImage for the analysis engine, not this
    // address-name projection (REG-MCP-AARCH64-ELF-SYMBOLS: $x and _start at the same VA).
    const pltThunkName = (sym) => arm64Elf && sym?.source === 'elf-plt-structure'
      && sym.stub === true && sym.name ? `${sym.name}@plt` : null;
    for (const sym of (image.symbols || [])) {
      // An undefined STT_FUNC / nlist is a link reference, not a VA-0
      // function; do not swallow genuinely defined VA-0 functions.
      if (sym.defined === false || (arm64Elf && isElfMappingSymbol(sym))) continue;
      const name = pltThunkName(sym);
      addSymbolRecord(name ? { ...sym, name } : sym, 'symbol');
    }
    for (const exp of (image.exports || [])) addSymbolRecord(exp, 'export');
    for (const imp of (image.imports || [])) addSymbolRecord(imp, 'import');

    const funcByStart = new Map();
    const pltThunksByAddress = new Map();
    const addFunctionSeed = (raw) => {
      const start = toBigIntOrNull(raw?.address ?? raw?.start ?? raw?.addr);
      if (start == null) return;
      const size = raw?.size != null && Number.isFinite(Number(raw.size)) && Number(raw.size) > 0
        ? BigInt(Math.trunc(Number(raw.size)))
        : 0n;
      const rawName = typeof raw?.name === 'string' && raw.name.trim() ? raw.name.trim() : null;
      const name = rawName || nameByAddr.get(start) || `sub_${start.toString(16)}`;
      if (rawName && !nameByAddr.has(start)) nameByAddr.set(start, rawName);
      const prev = funcByStart.get(start);
      if (!prev) {
        funcByStart.set(start, {
          start, end: size > 0n ? start + size : 0n, name, size: Number(size), declaredEnd: size > 0n,
          ...(raw.provisional === true ? { provisional: true } : {}),
        });
      } else {
        if (prev.name.startsWith('sub_') && !name.startsWith('sub_')) prev.name = name;
        if (prev.end === 0n && size > 0n) {
          prev.end = start + size;
          prev.size = Number(size);
          prev.declaredEnd = true;
        }
      }
    };

    for (const fn of (image.functions || [])) addFunctionSeed(fn);
    for (const sym of (image.symbols || [])) {
      if (sym.defined === false) continue;
      if (arm64Elf) {
        // The ELF parser already validates STT_FUNC ownership, and recognizes
        // trusted PLT instruction stubs separately through DT_JMPREL/GOT.
        // Bare labels inside the address range are not function starts.
        const name = pltThunkName(sym);
        if (name != null) {
          addFunctionSeed({ ...sym, name });
          if (sym.defined === true && sym.size === 16n && typeof sym.address === 'bigint'
              && typeof sym.gotAddress === 'bigint') {
            pltThunksByAddress.set(sym.address, { name, linkSymbol: sym.name, gotSlot: sym.gotAddress });
          }
        }
        continue;
      }
      const symAddr = toBigIntOrNull(sym?.address);
      const isFuncSym = sym?.isFunction === true
        || /func/i.test(String(sym?.kind || sym?.type || ''))
        || (textLo != null && textHi != null && symAddr != null && symAddr >= textLo && symAddr < textHi);
      if (isFuncSym) addFunctionSeed(sym);
    }
    // ELF image.functions already validates mapped entrypoints. In particular
    // ET_DYN e_entry=0 is a sentinel, unlike a proven ET_EXEC reset at VA 0.
    if (!arm64Elf && image.entrypoint != null && !funcByStart.has(image.entrypoint)) {
      addFunctionSeed({ address: image.entrypoint, name: nameByAddr.get(image.entrypoint) || '_start' });
    }

    const workers = new Set();
    serverWorkerBuckets.add(workers);
    const session = {
      realPath,
      fileSize: st.size,
      mtimeMs: st.mtimeMs,
      requestedArch,
      bytes,
      sha256,
      image,
      workers,
      runtime: null,
      runtimePromise: null,
      async close() {
        const rt = session.runtime;
        session.runtime = null;
        session.runtimePromise = null;
        const toTerminate = new Set(workers);
        if (rt?.backend) {
          for (const w of [rt.backend._legacyWorker, rt.backend._platformWorker, rt.backend._disasmWorker]) {
            if (w) toTerminate.add(w);
          }
          try { rt.backend.dispose(); } catch { /* ignore */ }
        }
        if (rt?.orchestrator) {
          try { await rt.orchestrator.close(); } catch { /* ignore */ }
        }
        await Promise.allSettled([...toTerminate].map((w) => w.terminate?.()));
        workers.clear();
        serverWorkerBuckets.delete(workers);
      },
    };

    // REG-MCP-AARCH64-ELF-DISCOVERY: an entrypoint-only stripped image can
    // contain calls to starts already found by App.ensureFunctions. Project
    // that discovery before summary/search/xrefs, not only upon decompilation.
    // Do not reimplement a second branch scanner for the linked ELF case.
    const product = linkedArm64Elf
      ? await ensureDecompilerRuntime(session).then((rt) => rt.app, () => null)
      : null;
    const discovery = linkedArm64Elf
      ? product?.symbols.functionDiscovery
        ?? { complete: false, capped: false, reasons: ['arm64-elf-discovery-unavailable'] }
      : null;
    for (const start of product?.symbols.funcs ?? []) {
      if (funcByStart.has(start)) continue;
      const end = product.symbols.declaredFunctionEnd(start);
      const evidence = product.symbols.functionEvidence(start);
      addFunctionSeed({ start, size: end == null ? null : end - start, provisional: evidence?.confirmed !== true });
    }

    const functions = [...funcByStart.values()].sort((a, b) => (a.start < b.start ? -1 : a.start > b.start ? 1 : 0));
    for (let i = 0; i < functions.length; i++) {
      const fn = functions[i];
      if (fn.end <= fn.start) {
        const nextStart = product
          ? product.symbols.functionWindowBound(fn.start)
          : i + 1 < functions.length ? functions[i + 1].start : textHi;
        if (nextStart != null && nextStart > fn.start) {
          fn.end = nextStart;
          fn.size = Number(fn.end - fn.start);
        } else {
          fn.end = fn.start + 4n;
          fn.size = 4;
        }
      }
      // Keep an associated demangled name but do not let an earlier local
      // alias at the same VA override the canonical function record.
      const record = symbolMap.get(`${fn.start.toString(16)}:${fn.name}`);
      nameByAddr.set(fn.start, record?.demangled || fn.name);
    }

    const symbols = [...symbolMap.values()];

    // Normalize image.strings
    const rawStrings = Array.isArray(image.strings) ? image.strings : [];
    const strings = [];
    for (const item of rawStrings) {
      if (!item || typeof item !== 'object') continue;
      const text = typeof item.text === 'string'
        ? item.text
        : (typeof item.value === 'string' ? item.value : (typeof item.str === 'string' ? item.str : ''));
      if (!text) continue;
      const addr = toBigIntOrNull(item.address ?? item.addr);
      strings.push({
        address: addr,
        addrHex: formatHex(addr),
        text,
        encoding: item.encoding || 'utf8',
        section: item.section ?? null,
      });
    }

    // The worker program index respects executable-region and data-in-code
    // boundaries. Include validated PLT starts in the projection so a known
    // call to a thunk remains visible without conflating it with its body.
    const machoObject = image.format === 'macho' && image.metadata?.filetype === 1;
    const missingRelocs = machoObject && image.sections.reduce((n, sec) =>
      n + (sec.nreloc ?? 0), 0) !== image.relocations.length;
    const machoBranchRelocs = machoObject ? new Set(image.relocations.filter((rel) =>
      rel.type === 2 && rel.section === primaryCodeSec?.name).map((rel) => rel.address)) : null;
    const program = linkedArm64Elf && !product?.program?.unsupported ? product?.program : null;
    const productGraph = program
      ? extractCallGraphFromProgram(program, { funcs: functions.map((fn) => fn.start) }, { allIndexedCallees: true }) : null;
    const callgraph = ARM64_ARCH_RE.test(String(image.arch || ''))
      ? buildArm64DirectCallgraph(primaryCodeSec?.source === 'unmapped-section' ? null : codeBytes, textVa, functions, {
        base: productGraph,
        declaredOnly: linkedArm64Elf,
        // If startup/scan failed or the projection was capped, keep known,
        // file-backed BL facts within declared functions.
        callsComplete: program?.graphCompleteness?.callsComplete === true,
        // MH_OBJECT ARM64_RELOC_BRANCH26 immediates are not final targets
        // (e.g. BL to _printf encoded with a zero/unresolved displacement).
        skipSite: linkedArm64Elf ? (pc) => image.isDataInCode(pc) : (pc) => missingRelocs || machoBranchRelocs?.has(pc) === true,
      }) : null;

    const symbolsAdapter = {
      funcs: functions.map((f) => ({ addr: f.start, start: f.start, end: f.end, name: f.name, size: f.size })),
      nameAt: (addr) => {
        const bi = toBigIntOrNull(addr);
        return bi != null ? (nameByAddr.get(bi) ?? null) : null;
      },
      label: (addr) => {
        const bi = toBigIntOrNull(addr);
        return bi != null ? (nameByAddr.get(bi) ?? `sub_${bi.toString(16)}`) : null;
      },
    };

    let analysis;
    try {
      analysis = runWasmStructuralAnalysis({
        arch: image.arch || 'arm64',
        codeBytes,
        textVa,
        textLo,
        textHi,
        dataSections,
        imageBase: image.imageBase,
        ptrSize,
        image,
        functions,
        symbols: symbolsAdapter,
        callgraph,
        engine: 'js',
      });
    } catch (error) {
      await session.close();
      throw error;
    }

    // Build adjacency maps from callgraph
    const callersByAddr = new Map();
    const calleesByAddr = new Map();
    const cgSource = analysis?.callgraph || callgraph;
    if (cgSource && cgSource.nodes && cgSource.edgeSrc && cgSource.edgeDst) {
      const edgeLen = Math.min(cgSource.edgeSrc.length, cgSource.edgeDst.length);
      for (let i = 0; i < edgeLen; i++) {
        const srcAddr = toBigIntOrNull(cgSource.nodes[cgSource.edgeSrc[i]]);
        const dstAddr = toBigIntOrNull(cgSource.nodes[cgSource.edgeDst[i]]);
        if (srcAddr == null || dstAddr == null) continue;
        let outSet = calleesByAddr.get(srcAddr);
        if (!outSet) { outSet = new Set(); calleesByAddr.set(srcAddr, outSet); }
        outSet.add(dstAddr);
        let inSet = callersByAddr.get(dstAddr);
        if (!inSet) { inSet = new Set(); callersByAddr.set(dstAddr, inSet); }
        inSet.add(srcAddr);
      }
    }

    // Plain C files may have an unclassified folder without any recovered classes.
    const classCount = analysis?.unifiedMetadata?.classes?.length
      ?? analysis?.cxxRtti?.classes?.length
      ?? 0;

    const summary = {
      path: realPath,
      sha256,
      format: image.format,
      arch: image.arch,
      bits,
      endian: image.endian || 'little',
      imageBase: formatHex(image.imageBase),
      entrypoint: formatHex(image.entrypoint),
      fileSize: bytes.length,
      sectionCount: sections.length,
      functionCount: functions.length,
      symbolCount: symbols.length,
      stringCount: strings.length,
      classCount,
      callgraphEdges: cgSource?.edgeSrc?.length ?? 0,
      ...(discovery ? { functionDiscovery: discovery } : {}),
      sections: sections.slice(0, 64).map((s) => ({
        name: s.name || '',
        segment: s.segment || null,
        address: formatHex(s.address),
        size: Number(s.size ?? 0n),
        execute: Boolean(s.perms?.execute),
      })),
      cached: false,
    };

    Object.assign(session, { functions, symbols, strings, nameByAddr, pltThunksByAddress,
      analysis, callersByAddr, calleesByAddr, summary });
    sessions.set(realPath, session);
    activeSessionKey = realPath;
    return summary;
  }

  /* ── Tool 2: search_symbols ───────────────────────────────── */

  async function handleSearchSymbols(args = {}) {
    const session = await resolveSession(args.path);
    if (typeof args.query !== 'string') throw new Error('query must be a string');
    const query = args.query.trim();

    const kind = typeof args.kind === 'string' ? args.kind : 'all';
    const useRegex = Boolean(args.regex);
    const limit = clampInt(args.limit, 50, 1, 500);
    const offset = clampInt(args.offset, 0, 0, 1_000_000);

    const classes = session.analysis?.unifiedMetadata?.classes || session.analysis?.cxxRtti?.classes || [];
    let matcher;
    if (useRegex) {
      const values = new Set();
      const add = value => { if (typeof value === 'string') values.add(value); };
      if (kind === 'all' || kind === 'function') {
        for (const fn of session.functions) { add(fn.name); add(formatHex(fn.start)); }
      }
      if (kind === 'all' || kind === 'symbol') {
        for (const sym of session.symbols) { add(sym.name); add(sym.demangled); add(sym.addrHex); }
      }
      if (kind === 'all' || kind === 'string') {
        for (const str of session.strings) add(str.text);
      }
      if (kind === 'all' || kind === 'class') {
        for (const cls of classes) add(cls?.name || cls?.demangled || cls?.className);
      }
      const matching = await matchSymbolRegex(query, [...values]);
      matcher = text => matching.has(text);
    } else {
      const lower = query.toLowerCase();
      matcher = (text) => typeof text === 'string' && text.toLowerCase().includes(lower);
    }

    const matches = [];
    const seen = new Set();
    const pushMatch = (entry, dedupeKey) => {
      if (dedupeKey && seen.has(dedupeKey)) return;
      if (dedupeKey) seen.add(dedupeKey);
      matches.push(entry);
    };

    if (kind === 'all' || kind === 'function') {
      for (const fn of session.functions) {
        if (matcher(fn.name) || matcher(formatHex(fn.start))) {
          pushMatch({
            kind: 'function',
            address: formatHex(fn.start),
            name: fn.name,
            size: fn.size,
            ...(session.pltThunksByAddress.has(fn.start) ? { entryKind: 'linkage-thunk' } : {}),
            ...(fn.provisional ? { provisional: true } : {}),
          }, `fn:${fn.start.toString(16)}`);
        }
      }
    }

    if (kind === 'all' || kind === 'symbol') {
      for (const sym of session.symbols) {
        if (matcher(sym.name) || matcher(sym.demangled) || matcher(sym.addrHex)) {
          pushMatch({
            kind: sym.kind || 'symbol',
            address: sym.addrHex,
            name: sym.name,
            ...(sym.demangled ? { demangled: sym.demangled } : {}),
            ...(sym.size != null ? { size: sym.size } : {}),
          }, `sym:${sym.addrHex}:${sym.name}`);
        }
      }
    }

    if (kind === 'all' || kind === 'string') {
      for (const str of session.strings) {
        if (matcher(str.text)) {
          pushMatch({
            kind: 'string',
            address: str.addrHex,
            text: str.text.length > 240 ? `${str.text.slice(0, 240)}...` : str.text,
            encoding: str.encoding,
            section: str.section,
          }, `str:${str.addrHex || ''}:${str.text.slice(0, 64)}`);
        }
      }
    }

    if (kind === 'all' || kind === 'class') {
      for (const cls of classes) {
        const clsName = cls?.name || cls?.demangled || cls?.className || '';
        if (clsName && matcher(clsName)) {
          pushMatch({
            kind: 'class',
            address: formatHex(cls.vtableAddr ?? cls.address ?? null),
            name: clsName,
            methodCount: Array.isArray(cls.methods) ? cls.methods.length : (cls.methodCount ?? 0),
          }, `cls:${clsName}`);
        }
      }
    }

    const total = matches.length;
    const page = matches.slice(offset, offset + limit);
    return {
      path: session.realPath,
      query,
      kind,
      total,
      offset,
      limit,
      matches: page,
    };
  }

  /* ── Tool 3: get_class_tree ───────────────────────────────── */

  async function handleGetClassTree(args = {}) {
    const session = await resolveSession(args.path);
    const hideSdk = args.hideSdk !== false;
    const hideNoise = args.hideNoise !== false;
    const maxDepth = clampInt(args.maxDepth, 4, 1, 16);
    const limit = clampInt(args.limit, 100, 1, 500);
    const queryLower = typeof args.query === 'string' && args.query.trim()
      ? args.query.trim().toLowerCase()
      : null;

    const tree = session.analysis?.virtualTree || null;
    if (!tree || !tree.nodes || typeof tree.nodes.values !== 'function') {
      return {
        path: session.realPath,
        rootId: 'root',
        hideSdk,
        hideNoise,
        totalFiltered: 0,
        stats: null,
        nodes: [],
      };
    }

    const allLabels = [];
    for (const node of tree.nodes.values()) {
      if (node && node.id !== (tree.rootId || 'root') && typeof node.label === 'string' && node.label) {
        allLabels.push(node.label);
      }
    }
    let learned = null;
    if (allLabels.length > 0) {
      try { learned = learnVendors(allLabels); } catch { learned = null; }
    }

    const tinyMap = session.analysis?.tinyFunctions?.byAddress instanceof Map
      ? session.analysis.tinyFunctions.byAddress
      : null;

    const rootId = tree.rootId || 'root';
    const rootNode = tree.nodes.get(rootId);
    const results = [];
    let skippedSdk = 0;
    let skippedNoise = 0;

    const walk = (node, depth) => {
      if (!node || depth > maxDepth) return;
      const children = Array.isArray(node.childFolderIds) ? node.childFolderIds : [];
      for (const childId of children) {
        const child = tree.nodes.get(childId);
        if (!child) continue;
        const isSdk = isVendorFolderNode(child, learned);
        if (hideSdk && isSdk) {
          skippedSdk++;
          continue;
        }
        const isNoise = isNoiseFolderNode(child);
        if (hideNoise && isNoise) {
          skippedNoise++;
          continue;
        }

        const fnAddrs = Array.isArray(child.functionAddrs) ? child.functionAddrs : [];
        const visibleFns = hideNoise && tinyMap
          ? fnAddrs.filter((a) => !tinyMap.has(a))
          : fnAddrs;

        const matchesQuery = !queryLower
          || String(child.label || '').toLowerCase().includes(queryLower)
          || String(child.fullPath || '').toLowerCase().includes(queryLower);

        if (matchesQuery && results.length < limit) {
          results.push({
            id: child.id,
            label: child.label,
            fullPath: child.fullPath || child.label,
            depth,
            kind: child.kind || 'folder',
            source: child.source || null,
            confidence: child.confidence || null,
            isSdk,
            functionCount: child.functionCount ?? visibleFns.length,
            directFunctionCount: visibleFns.length,
            childCount: Array.isArray(child.childFolderIds) ? child.childFolderIds.length : 0,
            sampleFunctions: visibleFns.slice(0, 8).map((va) => ({
              address: formatHex(va),
              name: nameForAddr(session, va),
            })),
          });
        }
        if (depth < maxDepth) {
          walk(child, depth + 1);
        }
      }
    };

    if (rootNode) walk(rootNode, 1);

    return {
      path: session.realPath,
      rootId,
      hideSdk,
      hideNoise,
      skippedSdk,
      skippedNoise,
      totalFiltered: results.length,
      stats: tree.stats || null,
      nodes: results,
    };
  }

  // ARM64 page relocations change the immediate field, not Rd or Rn.
  // Match the word AND the relocation shape before showing fixed operands;
  // leave paired, non-ordinary, or contradictory encodings opaque.
  function fixedMachOPageDisplay(word, mnemonic, relocations) {
    if (relocations.length !== 1) return null;
    const [relocation] = relocations;
    if (relocation.extern !== true || relocation.length !== 2) return null;
    const rd = word & 31;
    if (relocation.type === 3 && relocation.pcrel === true && mnemonic === 'adrp'
        && ((word & 0x9f000000) >>> 0) === 0x90000000) {
      return { mnemonic, registers:rd === 31 ? 'xzr, ' : `x${rd}, ` };
    }
    // Unsuffixed ADD Xd, Xn, #imm12; shifted and load/store forms have
    // different operand layouts and still use the opaque listing.
    const rn = (word >>> 5) & 31;
    // The provisional zero immediate can spell ADD involving SP as MOV.
    // Pending relocation may change that immediate, so print canonical ADD.
    const movAlias = mnemonic === 'mov' && ((word >>> 10) & 0xfff) === 0 && (rd === 31 || rn === 31);
    if (relocation.type === 4 && relocation.pcrel === false && (mnemonic === 'add' || movAlias)
        && (word >>> 22) === (0x91000000 >>> 22)) {
      const gprOrSp = (n) => n === 31 ? 'sp' : `x${n}`;
      return { mnemonic:'add', registers:`${gprOrSp(rd)}, ${gprOrSp(rn)}, ` };
    }
    return null;
  }

  // Assembly only: no effective address, import ABI, or CFG edge can be
  // inferred from a linker placeholder. In particular, zero imm26 is not a
  // call to VA 0, and an unlinked PAGE/PAGEOFF pair is not a live address.
  async function renderMachOObjectRelocations(session, rt, addr, maxLines) {
    const { app, backend } = rt;
    const slice = app.currentSlice();
    const info = slice?.info;
    const range = app.validatedFunctionRange(addr);
    const fail = (reason) => { throw new Error(`Mach-O relocation listing failed at ${formatHex(addr)}: ${reason}`); };
    if (session.image.format !== 'macho' || session.image.arch !== 'arm64' || session.image.endian !== 'little'
        || session.image.metadata?.filetype !== 1 || info?.filetype !== 1 || info.is64 !== true) {
      fail('requires-unlinked-little-endian-arm64-macho');
    }
    if (info.objectRelocationsComplete !== true || info.truncated || !Array.isArray(info.relocations)) fail('relocation-table-unavailable');
    if (session.image.metadata.machoMetadata?.reasons?.some((reason) => reason.startsWith('data-in-code:'))) {
      fail('data-in-code-table-unavailable');
    }
    if (!range.ok || range.start !== addr || (range.complete !== true && range.reason !== 'function-end-unproven')) {
      fail('exact-function-start-and-analysis-window-unavailable');
    }
    const { end, region } = range;
    const delta = addr - region.vmAddr, span = end - addr;
    const owner = session.image.sections.filter((s) => s.name === region.section && s.segment === region.segment);
    if (region.kind !== 'section' || !region.exec || owner.length !== 1 || owner[0].address !== region.vmAddr
        || owner[0].size !== region.size || owner[0].fileOffset !== region.fileOffset || region.truncated
        || delta < 0n || (delta & 3n) !== 0n || span <= 0n || (span & 3n) !== 0n
        || delta / 4n + BigInt(maxLines) > BigInt(Number.MAX_SAFE_INTEGER)) fail('instruction-mapping-unavailable');

    const sites = new Map();
    // Match the complete table for this owning section, not just a single
    // record or a same-named symbol at an unrelated address.
    const inSection = (r) => r.section === region.section && r.segment === region.segment;
    const sectionRelocs = session.image.relocations.filter(inSection);
    const workerRelocs = info.relocations.filter(inSection);
    if (sectionRelocs.length !== owner[0].nreloc || sectionRelocs.length !== workerRelocs.length) fail('relocation-table-unavailable');
    const recordKey = (r) => JSON.stringify([String(r.address), r.type, r.symbolIndex, r.symbol, r.pcrel, r.extern, r.length, r.addend]);
    const workerCounts = new Map();
    for (const r of workerRelocs) {
      const key = recordKey(r);
      workerCounts.set(key, (workerCounts.get(key) ?? 0) + 1);
    }
    for (const r of sectionRelocs) {
      const key = recordKey(r), count = workerCounts.get(key);
      if (!count) fail('relocation-table-unavailable');
      if (count === 1) workerCounts.delete(key);
      else workerCounts.set(key, count - 1);
    }
    for (const r of sectionRelocs) {
      // Only whole instruction-word sites are printable in this listing.
      // Reject overlap/unaligned widths instead of leaking the second word.
      if (typeof r.address !== 'bigint' || r.address < region.vmAddr || r.address >= region.vmAddr + region.size) {
        fail('relocation-site-unavailable');
      }
      const width = 1n << BigInt(r.length);
      if (r.address >= end || r.address + width <= addr) continue;
      if (r.address < addr || r.address + width > end || (r.address & 3n) !== 0n || width !== 4n) {
        fail('relocation-site-not-one-instruction');
      }
      const rows = sites.get(r.address);
      if (rows?.length >= 2) fail('relocation-site-ambiguous');
      if (rows) rows.push(r);
      else sites.set(r.address, [r]);
    }
    if (!sites.size) fail('no-code-relocations');
    const totalRows = span / 4n;
    if (totalRows > BigInt(Number.MAX_SAFE_INTEGER)) fail('function-range-too-large');
    const totalLines = Number(totalRows);
    const returnedLines = Math.min(totalLines, maxLines);
    const fileOffset = region.fileOffset + delta;
    const gen = backend.gen;
    const read = await backend.readAt(addr, returnedLines * 4, false);
    if (backend.gen !== gen || app.currentSlice() !== slice || !read?.found || read.region !== region.name
        || read.fileOffset !== fileOffset || !(read.bytes instanceof Uint8Array)
        || read.bytes.length !== returnedLines * 4) fail('instruction-mapping-unavailable');
    const byteIndex = Number(fileOffset);
    if (!Number.isSafeInteger(byteIndex) || byteIndex < 0 || byteIndex + read.bytes.length > session.bytes.byteLength
        || !read.bytes.every((byte, i) => byte === session.bytes[byteIndex + i])) fail('instruction-mapping-unavailable');
    const words = new DataView(read.bytes.buffer, read.bytes.byteOffset, read.bytes.byteLength);
    const listing = [], relocations = [];
    const startRow = Number(delta / 4n);
    let chunk = null, chunkIndex = -1;
    for (let i = 0; i < returnedLines; i++) {
      const row = startRow + i, rowAddr = addr + BigInt(i * 4);
      const nextChunk = Math.floor(row / CHUNK_ROWS);
      if (nextChunk !== chunkIndex) {
        chunk = await backend.fetchChunk(region.id, nextChunk, true);
        if (backend.gen !== gen || app.currentSlice() !== slice || chunk?.error || !(chunk?.bytes instanceof Uint8Array)) {
          fail('instruction-mapping-unavailable');
        }
        chunkIndex = nextChunk;
      }
      const rowIndex = row % CHUNK_ROWS;
      const word = words.getUint32(i * 4, true);
      const chunkOffset = rowIndex * 4;
      if (chunkOffset + 4 > chunk.bytes.length || [0, 1, 2, 3].some((j) => chunk.bytes[chunkOffset + j] !== read.bytes[i * 4 + j])) {
        fail('instruction-mapping-unavailable');
      }
      const mnemonic = chunk.mn?.[rowIndex];
      const at = sites.get(rowAddr);
      const prefix = formatHex(rowAddr) + ': ';
      const knownData = [0n, 1n, 2n, 3n].some((j) => session.image.isDataInCode(rowAddr + j));
      if (knownData && at) fail('relocation-site-is-data-in-code');
      if (knownData || !mnemonic || mnemonic.startsWith('.')) {
        if (at) fail('relocation-site-not-an-instruction');
        listing.push(prefix + '.long ' + formatHex(BigInt(word)) + ' ; data or undecoded');
      } else if (at) {
        const r = at[0];
        const opcode = word === 0x94000000 ? 'bl' : word === 0x14000000 ? 'b' : null;
        const supported = at.length === 1 && r.type === 2 && r.pcrel === true && r.extern === true
          && opcode === mnemonic && opcode != null
          && (r.symbolDefinition === 'undefined-external' || r.symbolDefinition === 'defined-in-object')
          && typeof r.symbol === 'string' && r.symbol.length <= 256;
        const named = typeof r.symbol === 'string' && r.symbol.length <= 256 ? r.symbol : null;
        const records = at.map((entry) => ({
          type: entry.type,
          symbol: typeof entry.symbol === 'string' && entry.symbol.length <= 256 ? entry.symbol : null,
          symbolDefinition: entry.symbolDefinition ?? null,
          ...(entry.isAddend ? { addend: entry.addend } : {}),
        }));
        const pageDisplay = fixedMachOPageDisplay(word, mnemonic, at);
        const displayedMnemonic = pageDisplay?.mnemonic ?? mnemonic;
        relocations.push({ address:formatHex(rowAddr), mnemonic:displayedMnemonic,
          kind:supported ? (opcode === 'bl' ? 'direct-call' : 'direct-branch') : 'unapplied-relocation',
          targetAddress:null, records });
        listing.push(supported
          ? prefix + mnemonic + ' ' + JSON.stringify(named) + ' ; link target, address unresolved'
          : prefix + displayedMnemonic + ' ' + (pageDisplay?.registers ?? '') + '<relocation pending> ; ' + records.map((e) =>
              `type=${e.type}${e.symbol == null ? '' : ' ' + JSON.stringify(e.symbol)}`).join(', '));
      } else {
        const operands = chunk.ops?.[rowIndex];
        listing.push(prefix + mnemonic + (operands ? ' ' + operands : ''));
      }
    }
    return {
      path:session.realPath, address:formatHex(addr), name:nameForAddr(session, addr),
      style:'relocations', idaStyleApplied:false, kind:'relocation-listing',
      representation:'aarch64-disassembly', completeness:'partial',
      reason:'macho-object-relocations-unapplied',
      extent:{ endAddress:formatHex(end), kind:range.complete === true ? 'proven-function' : 'analysis-window' },
      totalLines, returnedLines,
      truncated:returnedLines < totalLines, relocations, code:listing.join('\n'),
    };
  }

  /* ── Tool 4: decompile_function ───────────────────────────── */

  async function partialCallSites(app, query, snapshot, addr, reasons) {
    const symbolic = reasons.includes('macho-object-symbolic-imports');
    if (!symbolic && !reasons.includes('unknown-call-arguments')) return null;
    const range = app.validatedFunctionRange(addr);
    if (!range.ok || range.start !== addr || range.end - addr > 16384n) return null;
    const { value } = await query.function(snapshot, addr);
    const info = app.currentSlice()?.info;
    const object = info?.filetype === 1 && info.objectRelocationsComplete === true;
    return collectPartialCallSites(value, addr, range.end, info?.relocations ?? [], symbolic, object ? app.symbols : null);
  }

  async function handleDecompileFunction(args = {}) {
    const session = await resolveSession(args.path);
    const addr = resolveAddressInSession(session, args.address, args.name);

    // Non-ARM64 short-circuit before spawning any worker
    const arch = String(session.image?.arch || 'unknown');
    if (!ARM64_ARCH_RE.test(arch)) {
      throw new Error(`decompile_function currently supports ARM64/AArch64 binaries only (binary arch is "${arch}")`);
    }

    const style = args.style === 'raw' ? 'raw' : 'ida';
    const maxLines = clampInt(args.maxLines, 400, 1, 4000);

    const rt = await ensureDecompilerRuntime(session);
    if (args.style === 'relocations') {
      return withWorkerOwner(session.workers, () => renderMachOObjectRelocations(session, rt, addr, maxLines));
    }
    // REG-MCP-AARCH64-ELF-PLT-NAVIGATION: a named, structurally verified
    // PLT thunk is an addressable four-instruction entry but not an
    // ordinary function seed. Decode its own bytes; never substitute the
    // symbol's local body or claim a statically known binding.
    const thunk = session.pltThunksByAddress.get(addr);
    // The ELF parser proves the PLT0 header, DT_PLTGOT+16 tail, padding
    // and ordered JUMP_SLOT thunks together. Never infer PLT0 from a name.
    const resolver = session.image.metadata?.aarch64PltResolver;
    const isResolver = resolver?.source === 'elf-plt-structure' && resolver.address === addr;
    if (thunk || isResolver) {
      const length = isResolver ? 32 : 16;
      const entryName = isResolver ? nameForAddr(session, addr) : thunk.name;
      const decoded = await withWorkerOwner(session.workers, () =>
        rt.backend.disassembleAt(addr, { architecture: 'arm64', length }));
      const listing = decoded?.instructions;
      const expected = isResolver
        ? ['stp', 'adrp', 'ldr', 'add', 'br', 'nop', 'nop', 'nop']
        : ['adrp', 'ldr', 'add', 'br'];
      const fileOffset = session.image.addressToOffset(addr);
      if (!decoded?.supported || !decoded.ok || !decoded.found || !decoded.readComplete
          || fileOffset == null || toBigIntOrNull(decoded.fileOffset) !== toBigIntOrNull(fileOffset)
          || decoded.bytesConsumed !== length || !Array.isArray(listing) || listing.length !== expected.length
          || !listing.every((i, n) => i?.size === 4 && i.mnemonic === expected[n]
            && toBigIntOrNull(i.address) === addr + BigInt(4 * n))) {
        throw new Error(`Verified linkage entry ${entryName} at ${formatHex(addr)} could not be decoded.`);
      }
      return {
        path: session.realPath,
        address: formatHex(addr),
        name: entryName,
        kind: isResolver ? 'linkage-resolver' : 'linkage-thunk',
        representation: 'aarch64-disassembly',
        linkage: isResolver ? { byteLength: length } : { linkSymbol: thunk.linkSymbol, gotSlot: formatHex(thunk.gotSlot), byteLength: length },
        style,
        idaStyleApplied: false,
        completeness: 'complete',
        totalLines: listing.length,
        returnedLines: Math.min(maxLines, listing.length),
        truncated: listing.length > maxLines,
        code: listing.slice(0, maxLines).map((i) =>
          `${formatHex(i.address)}: ${i.mnemonic}${i.opStr ? ` ${i.opStr}` : ''}`).join('\n'),
      };
    }
    const executable = rt.app.executableRegionFor(addr);
    const symbols = rt.app.symbols;
    const proven = executable ? symbols.functionAt(addr) : null;
    const retryAt = (start) => {
      const name = session.functions.find((fn) => fn.start === start)?.name ?? nameForAddr(session, start);
      return `${name} (${formatHex(start)})`;
    };
    // MCP-EXACT-ENTRY: an ELF symbol with a proven extent can make the shared
    // query accept an interior VA and return the enclosing body. MCP promises
    // a start address; do not return that body mislabelled with the interior VA.
    if (proven && proven.start !== addr) {
      throw new Error(`Address ${formatHex(addr)} is inside ${retryAt(proven.start)}. Use the function start address.`);
    }
    const query = rt.query;
    const snapshot = await query.snapshot();
    // IDA is a display projection. Raw C and translation-unit output keep the
    // original C-compatible pipeline when only a machine access width is known.
    const dec = await withWorkerOwner(session.workers, () =>
      query.decompile(snapshot, addr, style === 'ida' ? { allowLinkedStorageDisplay: true } : {}));

    if (!dec || dec.status?.completeness === 'unsupported' || dec.value == null) {
      const reason = dec?.status?.reason || 'decompiler-unavailable';
      if (reason === 'function-symbol-missing') {
        if (!executable) throw new Error(`Address ${formatHex(addr)} is outside executable regions (${reason}).`);
        // Start-to-start bounds can include padding. This is only a hint after
        // a failed query, not proof of containment or a fallback analysis range.
        const suggestedStart = symbols.functionStartAt(addr);
        const hint = suggestedStart != null && suggestedStart !== addr
          ? ` Address ${formatHex(addr)} may be inside ${retryAt(suggestedStart)}; try the function start address.`
          : '';
        throw new Error(`No function starts at ${formatHex(addr)} (${reason}).${hint}`);
      }
      throw new Error(`Decompilation failed at ${formatHex(addr)}: ${reason}`);
    }

    const rawCode = unwrapDecompileValue(dec.value);
    if (rawCode == null) {
      throw new Error(`Decompiler returned empty output at ${formatHex(addr)}`);
    }

    const name = nameForAddr(session, addr);
    let finalCode = rawCode;
    let idaStyleApplied = false;
    let callerEvidence = false;
    if (style === 'ida') {
      const lines = dec.value?.lines;
      const program = rt.app.program;
      const callDisplay = projectMcpDirectCallNames(rawCode, lines, addr, session,
        program?.callSitesTo?.bind(program));
      const entryDisplay = projectMcpEntryName(callDisplay, lines, addr, name);
      const textConsumers = await stringConsumers(session, query, snapshot, lines);
      let projected = entryDisplay;
      const staticElf = session.image.format === 'elf' && session.image.arch === 'arm64' &&
        session.image.endian === 'little' && session.image.metadata.type === 2;
      if (staticElf) {
        projected = await displayCallPairs(projected, lines, session, query, snapshot);
        callerEvidence = projected !== entryDisplay;
        projected = displayFrameSave(projected, lines, site => elfWord(session, toBigIntOrNull(site)));
        projected = displayGlobalSlots(displayStackSlots(projected), session.image);
        if (projected.includes('void ' + name + '(uint64_t a1)')) {
          const identity = displayRetX0(projected, addr, name, session.functions, program?.callSitesTo?.(addr),
            site => elfWord(session, site), site => directTarget(session, site), session.callersByAddr.get(addr));
          callerEvidence ||= identity !== projected;
          projected = identity;
        }
      }
      const styled = idaStyleText(projectElfStringDisplay(projected, { ...session, textConsumers }));
      finalCode = dec.status?.reason === 'macho-object-symbolic-imports'
        ? darwinPrintPair(styled.code, lines, rt.app, session, addr)
        : styled.code;
      if (staticElf) finalCode = displayReadonlyWords(restoreStackAddress(finalCode, projected), projected, session);
      // REG-ELF-ENTRY-DATA: an unused ABI live-in is not a formal
      // parameter of an exact, prototyped C void(void) entry definition.
      const entry = staticElf && session.image.entrypoint === addr && symbols.functionPrototypeAt?.(addr)?.dwarfVoidEntry;
      if (entry && entry.name === name && session.functions.some(fn => fn.start === addr && fn.size === entry.size)) {
        const sig = /^(?:void|unsigned __int64) (\w+)\((?:void|(?:unsigned __int64|double) a1(?:, unsigned __int64 a2)?)\)\n\{/m.exec(finalCode);
        if (sig && sig[1] === name && !/\ba[12]\b|\breturn\s+[^;\s]/.test(finalCode.slice(sig.index + sig[0].length))) {
          finalCode = finalCode.replace(sig[0], 'void ' + name + '(void)\n{');
        }
      }
      idaStyleApplied = mcpIdaDisplayApplied(rawCode, entryDisplay, styled);
    }

    // An IDA projection may recover a readable expression while the raw
    // producer is still missing ABI evidence. Keep every producer diagnostic.
    const lossReasons = [...new Set([
      ...(callerEvidence ? ['arm64-caller-evidence'] : []),
      ...(dec.status?.completeness === 'partial' && dec.status.reason ? [dec.status.reason] : []),
      ...(Array.isArray(dec.status?.lossReasons) ? dec.status.lossReasons : []),
    ])];
    // REG-MCP-PARTIAL-CALLS: opt in so the existing compact client
    // still sees the complete metadata for callers with many sites.
    const callSites = args.includeCallSites === true && style === 'ida' && lossReasons.length
      ? await withWorkerOwner(session.workers, () =>
        partialCallSites(rt.app, query, snapshot, addr, lossReasons)) : null;
    const allLines = finalCode.split('\n');
    const truncated = allLines.length > maxLines;
    const outputCode = truncated ? allLines.slice(0, maxLines).join('\n') : finalCode;

    return {
      path: session.realPath,
      address: formatHex(addr),
      name,
      style,
      idaStyleApplied,
      completeness: callerEvidence ? 'partial' : dec.status?.completeness ?? 'complete',
      ...(lossReasons.length ? { reason:lossReasons[0], lossReasons } : {}),
      ...(callSites ? { callSites } : {}),
      ...(dec.status?.reason === 'macho-object-symbolic-imports'
        ? { representation:'symbolic-pseudocode', reason:dec.status.reason } : {}),
      totalLines: allLines.length,
      returnedLines: truncated ? maxLines : allLines.length,
      truncated,
      code: outputCode,
    };
  }

  /* ── Tool 5: get_xrefs ────────────────────────────────────── */

  async function handleGetXrefs(args = {}) {
    const session = await resolveSession(args.path);
    const addr = resolveAddressInSession(session, args.address, args.name);
    const direction = ['both', 'to', 'from'].includes(args.direction) ? args.direction : 'both';
    const limit = clampInt(args.limit, 100, 1, 500);

    const toSet = new Set();
    const fromSet = new Set();

    if (direction === 'both' || direction === 'to') {
      const callers = session.callersByAddr.get(addr);
      if (callers) {
        for (const c of callers) toSet.add(c);
      }
      const progCallers = session.runtime?.app?.program?.callersOf?.(addr, limit);
      if (Array.isArray(progCallers)) {
        for (const c of progCallers) {
          const bi = toBigIntOrNull(c?.addr ?? c?.address ?? c);
          if (bi != null) toSet.add(bi);
        }
      }
    }

    if (direction === 'both' || direction === 'from') {
      const callees = session.calleesByAddr.get(addr);
      if (callees) {
        for (const c of callees) fromSet.add(c);
      }
      const progCallees = session.runtime?.app?.program?.calleesOf?.(addr, limit);
      if (Array.isArray(progCallees)) {
        for (const c of progCallees) {
          const bi = toBigIntOrNull(c?.addr ?? c?.address ?? c);
          if (bi != null) fromSet.add(bi);
        }
      }
    }

    const toList = [...toSet].slice(0, limit).map((va) => ({
      address: formatHex(va),
      name: nameForAddr(session, va),
      kind: 'call',
    }));
    const fromList = [...fromSet].slice(0, limit).map((va) => ({
      address: formatHex(va),
      name: nameForAddr(session, va),
      kind: 'call',
    }));

    const structuralHints = [];
    const xrefByFn = session.analysis?.xrefLinks?.byFunction;
    if (xrefByFn instanceof Map) {
      const linkInfo = xrefByFn.get(addr) || xrefByFn.get(formatHex(addr));
      if (linkInfo) {
        if (Array.isArray(linkInfo.vtables)) {
          for (const vt of linkInfo.vtables.slice(0, 16)) {
            structuralHints.push({ kind: 'vtable', address: formatHex(vt?.va ?? vt?.address ?? vt) });
          }
        }
        if (Array.isArray(linkInfo.constTables)) {
          for (const ct of linkInfo.constTables.slice(0, 16)) {
            structuralHints.push({ kind: 'constTable', address: formatHex(ct?.va ?? ct?.address ?? ct) });
          }
        }
      }
    }

    return {
      path: session.realPath,
      address: formatHex(addr),
      name: nameForAddr(session, addr),
      direction,
      toCount: toSet.size,
      fromCount: fromSet.size,
      to: toList,
      from: fromList,
      structuralHints,
    };
  }

  /* ── Tool 6: find_paths ───────────────────────────────────── */

  async function handleFindPaths(args = {}) {
    const session = await resolveSession(args.path);
    const fromAddr = resolveAddressInSession(session, toBigIntOrNull(args.from) != null ? args.from : null, toBigIntOrNull(args.from) == null ? args.from : null);
    const toAddr = resolveAddressInSession(session, toBigIntOrNull(args.to) != null ? args.to : null, toBigIntOrNull(args.to) == null ? args.to : null);

    const maxDepth = clampInt(args.maxDepth, 8, 1, 20);
    const maxPaths = clampInt(args.maxPaths, 5, 1, 20);
    const maxExpandedNodes = clampInt(args.maxExpandedNodes, DEFAULT_MAX_EXPANDED_NODES, 1, DEFAULT_MAX_EXPANDED_NODES);

    const getNeighbors = (va) => {
      const set = new Set();
      const cg = session.calleesByAddr.get(va);
      if (cg) {
        for (const dst of cg) set.add(dst);
      }
      const prog = session.runtime?.app?.program?.calleesOf?.(va, 256);
      if (Array.isArray(prog)) {
        for (const dst of prog) {
          const bi = toBigIntOrNull(dst?.addr ?? dst?.address ?? dst);
          if (bi != null) set.add(bi);
        }
      }
      return [...set];
    };

    const formatPath = (addrs) => addrs.map((va) => ({
      address: formatHex(va),
      name: nameForAddr(session, va),
    }));

    if (fromAddr === toAddr) {
      return {
        path: session.realPath,
        from: { address: formatHex(fromAddr), name: nameForAddr(session, fromAddr) },
        to: { address: formatHex(toAddr), name: nameForAddr(session, toAddr) },
        found: true,
        expandedNodes: 1,
        budgetExhausted: false,
        paths: [formatPath([fromAddr])],
      };
    }

    const foundPaths = [];
    let expandedNodes = 0;
    let budgetExhausted = false;

    // BFS over simple paths (no repeated vertices in any path)
    const queue = [[fromAddr]];
    let qHead = 0;

    while (qHead < queue.length && foundPaths.length < maxPaths) {
      if (expandedNodes >= maxExpandedNodes) {
        budgetExhausted = true;
        break;
      }
      const currentPath = queue[qHead++];
      expandedNodes++;
      const depth = currentPath.length - 1;
      if (depth >= maxDepth) continue;

      const last = currentPath[currentPath.length - 1];
      const neighbors = getNeighbors(last);
      for (let i = 0; i < neighbors.length; i++) {
        const next = neighbors[i];
        // Simple-path check: reject any cycle
        if (currentPath.includes(next)) continue;
        if (next === toAddr) {
          foundPaths.push(formatPath([...currentPath, next]));
          if (foundPaths.length >= maxPaths) break;
        } else if (depth + 1 < maxDepth) {
          // BFS never processes more than maxExpandedNodes paths. Reserving
          // queue slots prevents a wide indexed fanout from allocating a
          // frontier larger than the path budget (target hits are still tried).
          if (queue.length < maxExpandedNodes) queue.push([...currentPath, next]);
          else budgetExhausted = true;
        }
      }
    }

    return {
      path: session.realPath,
      from: { address: formatHex(fromAddr), name: nameForAddr(session, fromAddr) },
      to: { address: formatHex(toAddr), name: nameForAddr(session, toAddr) },
      found: foundPaths.length > 0,
      expandedNodes,
      budgetExhausted: budgetExhausted && foundPaths.length < maxPaths,
      paths: foundPaths,
    };
  }

  /* ── JSON-RPC Request Router ──────────────────────────────── */

  const toolHandlers = Object.assign(Object.create(null), {
    open_binary(args) {
      if (closing) throw new Error('MCP server is closing');
      const next = openQueue.then(() => handleOpenBinary(args));
      openQueue = next.then(() => {}, () => {});
      return next;
    },
    search_symbols: handleSearchSymbols,
    get_class_tree: handleGetClassTree,
    decompile_function: handleDecompileFunction,
    get_xrefs: handleGetXrefs,
    find_paths: handleFindPaths,
  });

  async function handleJsonRpc(msg) {
    if (!msg || typeof msg !== 'object' || Array.isArray(msg)) {
      return {
        jsonrpc: '2.0',
        id: null,
        error: { code: -32600, message: 'Invalid Request' },
      };
    }

    const hasId = Object.prototype.hasOwnProperty.call(msg, 'id') && msg.id !== undefined;
    const id = hasId ? msg.id : null;
    const method = msg.method;

    if (typeof method !== 'string') {
      if (!hasId) return null;
      return {
        jsonrpc: '2.0',
        id,
        error: { code: -32600, message: 'Invalid Request: missing method' },
      };
    }

    // Notifications have no id and must not receive a response
    if (!hasId) {
      return null;
    }

    if (method === 'initialize') {
      const requestedVersion = typeof msg.params?.protocolVersion === 'string'
        ? msg.params.protocolVersion
        : DEFAULT_PROTOCOL_VERSION;
      return {
        jsonrpc: '2.0',
        id,
        result: {
          protocolVersion: requestedVersion,
          capabilities: { tools: {} },
          serverInfo: { name: SERVER_NAME, version: SERVER_VERSION },
        },
      };
    }

    if (method === 'ping') {
      return { jsonrpc: '2.0', id, result: {} };
    }

    if (method === 'tools/list') {
      return {
        jsonrpc: '2.0',
        id,
        result: { tools: TOOL_DEFINITIONS },
      };
    }

    if (method === 'tools/call') {
      const toolName = msg.params?.name;
      const toolArgs = msg.params?.arguments ?? {};
      const handler = typeof toolName === 'string' && Object.prototype.hasOwnProperty.call(toolHandlers, toolName) ? toolHandlers[toolName] : null;
      if (!handler) {
        return {
          jsonrpc: '2.0',
          id,
          result: {
            content: [{ type: 'text', text: `Unknown tool: ${String(toolName)}` }],
            isError: true,
          },
        };
      }
      try {
        const output = await handler(toolArgs);
        return {
          jsonrpc: '2.0',
          id,
          result: {
            content: [{ type: 'text', text: JSON.stringify(output, null, 2) }],
            isError: false,
          },
        };
      } catch (err) {
        return {
          jsonrpc: '2.0',
          id,
          result: {
            content: [{ type: 'text', text: String(err?.message || err) }],
            isError: true,
          },
        };
      }
    }

    return {
      jsonrpc: '2.0',
      id,
      error: { code: -32601, message: `Method not found: ${method}` },
    };
  }

  function countServerLiveWorkers() {
    let count = 0;
    for (const bucket of serverWorkerBuckets) {
      count += bucket.size;
    }
    return count;
  }

  async function close() {
    closing = true;
    await openQueue;
    const openSessions = [...sessions.values()];
    sessions.clear();
    activeSessionKey = null;
    await Promise.allSettled(openSessions.map((s) => s.close()));
    const remaining = [];
    for (const bucket of serverWorkerBuckets) {
      for (const w of bucket) remaining.push(w);
    }
    if (remaining.length > 0) {
      await Promise.allSettled(remaining.map((w) => w.terminate?.()));
    }
    serverWorkerBuckets.clear();
  }

  return {
    handleJsonRpc,
    close,
    getSessionKeys: () => [...sessions.keys()],
    getActiveSessionKey: () => activeSessionKey,
    getSession: (key) => sessions.get(key) || null,
    getLiveWorkerCount: () => countServerLiveWorkers(),
  };
}

/* ── CLI Argument Parser & Stdio Runner ─────────────────────── */

function parseCliArgs(argv) {
  let rootDir = null;
  let maxBinaryBytes = MAX_BINARY_BYTES;
  let showHelp = false;

  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === '--help' || arg === '-h') {
      showHelp = true;
    } else if (arg === '--root' || arg.startsWith('--root=')) {
      rootDir = arg === '--root' ? argv[++i] : arg.slice('--root='.length);
      if (!rootDir?.trim() || rootDir.startsWith('--')) throw new Error('--root requires a directory');
    } else if (arg === '--max-bytes' && i + 1 < argv.length) {
      maxBinaryBytes = Number(argv[++i]);
    } else if (arg.startsWith('--max-bytes=')) {
      maxBinaryBytes = Number(arg.slice('--max-bytes='.length));
    }
  }

  return { rootDir, maxBinaryBytes, showHelp };
}

function redirectConsoleToStderr() {
  const writeStderr = (...args) => {
    const text = args.map((a) => (typeof a === 'string' ? a : String(a))).join(' ');
    try { process.stderr.write(`${text}\n`); } catch { /* ignore */ }
  };
  console.log = writeStderr;
  console.info = writeStderr;
  console.debug = writeStderr;
  console.warn = writeStderr;
  console.error = writeStderr;
}

async function runCli() {
  const { rootDir, maxBinaryBytes, showHelp } = parseCliArgs(process.argv.slice(2));
  if (showHelp) {
    process.stderr.write(
      `Usage: node scripts/hex-ida-mcp.mjs [--root <dir>] [--max-bytes <bytes>]\n`
      + `Local JSON-RPC 2.0 over stdio MCP server for Hex-IDA.\n`
      + `Relative binary paths use --root, or the server working directory if omitted.\n`
      + `Guide: docs/LOCAL_MCP.md (decompile_function: ARM64 only).\n`,
    );
    process.exit(0);
  }

  redirectConsoleToStderr();

  const server = createMcpServer({ rootDir, maxBinaryBytes });
  let chain = Promise.resolve();
  let shutdownPromise;

  const writeResponse = (response, mode) => {
    if (!response) return;
    try {
      process.stdout.write(encodeFrame(response, mode));
    } catch {
      /* ignore broken pipe */
    }
  };

  const decoder = new StdioFrameDecoder({
    maxFrameBytes: MAX_FRAME_BYTES,
    onMessage: (msg, mode) => {
      chain = chain
        .then(async () => {
          const response = await server.handleJsonRpc(msg);
          writeResponse(response, mode);
        })
        .catch((err) => {
          writeResponse(
            {
              jsonrpc: '2.0',
              id: msg?.id ?? null,
              error: { code: -32603, message: String(err?.message || err) },
            },
            mode,
          );
        });
    },
    onError: ({ code, message, mode }) => {
      chain = chain.then(() => {
        writeResponse(
          {
            jsonrpc: '2.0',
            id: null,
            error: { code, message },
          },
          mode,
        );
      });
    },
  });

  const shutdown = () => shutdownPromise ??= (async () => {
    try { await chain; } catch { /* ignore */ }
    try { await server.close(); } catch { /* ignore */ }
  })();

  process.stdin.on('data', (chunk) => {
    decoder.push(chunk);
  });

  process.stdin.on('end', () => {
    void shutdown();
  });

  process.stdin.on('close', () => {
    void shutdown();
  });

  process.on('SIGINT', () => {
    void shutdown().finally(() => process.exit(0));
  });

  process.on('SIGTERM', () => {
    void shutdown().finally(() => process.exit(0));
  });
}

function isMainModule() {
  if (!process.argv[1]) return false;
  try {
    return path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
  } catch {
    return false;
  }
}

if (isMainModule()) {
  runCli().catch(error => {
    console.error(error.message);
    process.exitCode = 1;
  });
}
