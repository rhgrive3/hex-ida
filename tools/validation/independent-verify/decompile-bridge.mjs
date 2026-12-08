#!/usr/bin/env node
/**
 * Batch bridge from the independent verifier (Python) to the shipped ARM64
 * WASM decompiler entry point (`hex_engine_decompile_arm64`).
 *
 * The verifier never imports decompiler internals: it hands machine words and
 * a base address to the same exported entry the product uses and receives the
 * emitted C text plus status/tier/loss metadata. One process serves a whole
 * batch so the 3 MiB module is instantiated once.
 *
 * Input  (stdin, JSON lines): {"id": str, "words": [u32...], "base": "0x2000", "name": str, "flags": int}
 * Output (stdout, JSON lines): {"id", "status", "tier", "emitter", "loss", "code", "ms"}
 *
 * Usage: node decompile-bridge.mjs [--wasm <path>]  < requests.jsonl
 */
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import readline from 'node:readline';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../..');
const argv = process.argv.slice(2);
const wasmIdx = argv.indexOf('--wasm');
const wasmPath = wasmIdx >= 0 ? path.resolve(argv[wasmIdx + 1]) : path.join(ROOT, 'wasm/hex_engine.wasm');
const wasmBytes = fs.readFileSync(wasmPath);
const wasmSha256 = createHash('sha256').update(wasmBytes).digest('hex');

async function instantiate() {
  return (await WebAssembly.instantiate(wasmBytes)).instance.exports;
}

let engine = await instantiate();
if (typeof engine.hex_engine_init === 'function') engine.hex_engine_init();

function decompileOne(req) {
  const words = req.words;
  const name = req.name || `fn_${req.id}`;
  engine.hex_engine_scratch_reset();
  const wordsPtr = engine.hex_engine_scratch_alloc(Math.max(4, words.length * 4));
  const symbol = new TextEncoder().encode(name);
  const symbolPtr = engine.hex_engine_scratch_alloc(symbol.length + 1);
  const memory = new DataView(engine.memory.buffer);
  words.forEach((word, index) => memory.setUint32(wordsPtr + index * 4, word >>> 0, true));
  new Uint8Array(engine.memory.buffer, symbolPtr, symbol.length + 1).set([...symbol, 0]);
  const t0 = performance.now();
  const status = engine.hex_engine_decompile_arm64(
    wordsPtr, words.length, BigInt(req.base ?? '0x2000'), symbolPtr, symbol.length, req.flags ?? 0);
  const ms = performance.now() - t0;
  const tier = engine.hex_engine_decompile_last_tier();
  const emitter = engine.hex_engine_decompile_get_emitter_id();
  const loss = engine.hex_engine_decompile_get_loss_flags();
  const ptr = engine.hex_engine_decompile_get_text_ptr();
  const len = engine.hex_engine_decompile_get_text_len();
  const code = status === 0 && ptr && len
    ? new TextDecoder().decode(new Uint8Array(engine.memory.buffer, ptr, len)) : '';
  return { id: req.id, status, tier, emitter, loss, code, ms: Math.round(ms * 1000) / 1000 };
}

process.stdout.write(JSON.stringify({ hello: 'hex-iv-bridge/v1', wasmPath, wasmSha256 }) + '\n');
const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
for await (const line of rl) {
  if (!line.trim()) continue;
  const req = JSON.parse(line);
  let out;
  try {
    out = decompileOne(req);
  } catch (error) {
    // A trap leaves the instance in an unknown state: report it as a typed
    // engine failure and start the next request from a fresh instance.
    out = { id: req.id, status: -1, tier: -1, emitter: -1, loss: 0, code: '', trap: String(error?.message ?? error) };
    engine = await instantiate();
    if (typeof engine.hex_engine_init === 'function') engine.hex_engine_init();
  }
  process.stdout.write(JSON.stringify(out) + '\n');
}
