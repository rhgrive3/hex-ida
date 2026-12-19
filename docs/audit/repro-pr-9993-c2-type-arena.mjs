// PR #9993 lane C2 replay for ledger row 25 (B7 type_arena.cpp, PR9993-B7-25).
//
// Compiles the production cpp/src/analysis/type_arena.cpp for wasm32 (standalone: zero imports)
// and lets JavaScript grow linear memory the way another allocator (WasmPageBroker, decompiler
// PageBroker) does. The type arena must never hand out bytes inside pages it did not grow itself:
//   A. after its first commit, a foreign memory.grow makes further commits fail closed;
//   B. before its first commit, a foreign memory.grow moves the arena base past those pages.
// The batch-7 base adopted every page up to memory.size as committed arena space.
//
// Usage: node docs/audit/repro-pr-9993-c2-type-arena.mjs [--src <type_arena.cpp>]
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const argv = process.argv.slice(2);
const si = argv.indexOf('--src');
const SRC = si >= 0 ? path.resolve(argv[si + 1]) : path.join(ROOT, 'cpp/src/analysis/type_arena.cpp');
const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'pr9993-c2-ta-'));
const PAGE = 65536;

let bytes;
try {
  execFileSync('clang++', ['--target=wasm32', '-std=c++20', '-Os', '-nostdlib', '-fno-exceptions', '-fno-rtti',
    '-mbulk-memory', `-I${path.join(ROOT, 'cpp/include')}`, `-I${path.join(ROOT, 'cpp/src')}`, '-c', SRC,
    '-o', path.join(TMP, 'ta.o')]);
  execFileSync('wasm-ld', ['--no-entry', '--export-dynamic', '--max-memory=134217728', '-o', path.join(TMP, 'ta.wasm'),
    path.join(TMP, 'ta.o')]);
  bytes = fs.readFileSync(path.join(TMP, 'ta.wasm'));
} finally {
  fs.rmSync(TMP, { recursive: true, force: true });
}
const mod = new WebAssembly.Module(bytes);
assert.deepEqual(WebAssembly.Module.imports(mod), []);
const fresh = () => new WebAssembly.Instance(mod, {}).exports;

let checks = 0;
const failures = [];
const check = (ok, label) => { checks++; if (!ok) failures.push(label); };
const inForeign = (p, lo, hi, n) => p !== 0 && p < hi && p + n > lo;

for (const foreignPages of [1, 3, 17]) {
  // A. foreign growth after the first commit.
  let ex = fresh();
  check(ex.hex_type_arena_init() === 0, 'A init');
  const p1 = ex.hex_type_arena_bump_alloc(0, 16, 8) >>> 0;
  check(p1 !== 0, 'A first allocation');
  const lo = ex.memory.buffer.byteLength;
  ex.memory.grow(foreignPages);
  const hi = lo + foreignPages * PAGE;
  new Uint8Array(ex.memory.buffer).fill(0xab, lo, hi);  // the foreign owner's data
  const got = [];
  for (const [slot, n] of [[7, 64], [5, 16], [8, 4096], [6, 128], [0, 32]]) {
    const p = ex.hex_type_arena_bump_alloc(slot, n, 8) >>> 0;
    got.push(p);
    check(!inForeign(p, lo, hi, n), `A(${foreignPages}) slot ${slot} allocation ${p.toString(16)} overlaps foreign [${lo.toString(16)},${hi.toString(16)})`);
    if (p) new Uint8Array(ex.memory.buffer).fill(0x11, p, p + n);
  }
  const foreign = new Uint8Array(ex.memory.buffer, lo, hi - lo);
  check(foreign.every((b) => b === 0xab), `A(${foreignPages}) foreign bytes intact`);
  check(got[0] === 0, `A(${foreignPages}) commit past the foreign frontier fails closed`);
  check(got[4] !== 0, `A(${foreignPages}) already-committed slot 0 still allocates`);

  // B. foreign growth before the first commit.
  ex = fresh();
  check(ex.hex_type_arena_init() === 0, 'B init');
  const blo = ex.memory.buffer.byteLength;
  ex.memory.grow(foreignPages);
  const bhi = blo + foreignPages * PAGE;
  const q = ex.hex_type_arena_bump_alloc(0, 64, 8) >>> 0;
  check(q !== 0, `B(${foreignPages}) first allocation succeeds`);
  check(!inForeign(q, blo, bhi, 64) && q >= bhi, `B(${foreignPages}) first allocation ${q.toString(16)} rebased past foreign pages`);
}

for (const f of failures) console.log('FAIL ' + f);
console.log(`repro-pr-9993-c2-type-arena: ${checks - failures.length}/${checks} checks passed (src=${path.relative(ROOT, SRC)})`);
if (failures.length) process.exit(1);
