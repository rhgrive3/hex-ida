import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { extractMachoArm64Functions } from '../../tools/perf/wo5-oom-audit.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(__dirname, '../..');
const WASM_PATH = path.join(REPO_ROOT, 'wasm/hex_engine.wasm');
const MAX_WASM_BYTES = 64 * 1024 * 1024;

function instantiateFreshWasm() {
  const mod = new WebAssembly.Module(fs.readFileSync(WASM_PATH));
  const inst = new WebAssembly.Instance(mod, {});
  const ex = inst.exports;
  assert.equal(ex.hex_engine_init(), 0);
  return ex;
}

test('WO-5: real fixtures:large OOM-reproducer functions return 0 OOM', () => {
  const battlecatsPath = path.join(REPO_ROOT, 'tests/.real-fixtures/battlecats');
  // Registry lane nightly declares needs: fixtures:large. A missing fixture fails closed.
  assert.ok(fs.existsSync(battlecatsPath), `real fixture missing: ${battlecatsPath} (run npm run fixtures:large)`);
  const fns = extractMachoArm64Functions(fs.readFileSync(battlecatsPath), 'battlecats', 20);
  const largeFns = fns.filter((f) => f.wordCount >= 65);
  assert.ok(largeFns.length >= 40);

  const ex = instantiateFreshWasm();
  let oomCount = 0;
  let okCount = 0;
  for (const fn of largeFns) {
    ex.hex_engine_scratch_reset();
    const ptr = ex.hex_engine_scratch_alloc(fn.words.byteLength);
    assert.ok(ptr > 0);
    new Uint32Array(ex.memory.buffer, ptr, fn.words.length).set(fn.words);
    const rc = ex.hex_engine_decompile_arm64(ptr, fn.words.length, fn.baseAddr, 0, 0, 0);
    if (rc === 2) oomCount += 1;
    if (rc === 0) okCount += 1;
  }
  assert.equal(oomCount, 0, 'real fixtures:large functions must produce 0 HEX_ERR_OOM');
  assert.ok(okCount > 0, 'real fixtures:large large functions must produce OK outputs');
  assert.ok(ex.memory.buffer.byteLength <= MAX_WASM_BYTES);
});
