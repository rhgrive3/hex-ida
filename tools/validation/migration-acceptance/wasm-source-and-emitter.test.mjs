import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';

const root = realpathSync(process.env.HEX_ACCEPTANCE_ROOT ?? fileURLToPath(new URL('../../../', import.meta.url)));
const wasmPath = 'wasm/hex_engine.wasm';
const wrapperPath = 'js/core/hex-engine-wasm.js';

function sha256(bytes) {
  return createHash('sha256').update(bytes).digest('hex');
}

function run(command, args, cwd = root) {
  const result = spawnSync(command, args, { cwd, encoding: 'utf8', maxBuffer: 4 * 1024 * 1024, timeout: 360_000 });
  assert.ifError(result.error);
  assert.equal(result.status, 0, `${command} ${args.join(' ')} failed\n${result.stderr ?? ''}\n${result.stdout ?? ''}`);
  return result.stdout.trim();
}

test('committed WASM and the static loader embed identical bytes', async (t) => {
  const { HEX_ENGINE_WASM_BASE64 } = await import(pathToFileURL(join(root, wrapperPath)));
  const wasm = readFileSync(join(root, wasmPath));
  assert.ok(wasm.length > 0);
  assert.equal(sha256(Buffer.from(HEX_ENGINE_WASM_BASE64, 'base64')), sha256(wasm));
  assert.deepEqual(WebAssembly.Module.imports(new WebAssembly.Module(wasm)), []);
  t.diagnostic(`shipped WASM sha256 ${sha256(wasm)}`);
});

test('two clean source builds reproduce the shipped WASM and loader', { timeout: 750_000 }, (t) => {
  const sha = run('git', ['rev-parse', 'HEAD']);
  const tools = ['clang++', 'wasm-ld', 'wasm-opt'];
  const probes = tools.map((tool) => spawnSync(tool, ['--version'], { encoding: 'utf8', timeout: 5_000 }));
  const unavailable = tools.filter((_, index) => probes[index].status !== 0);
  assert.equal(unavailable.length, 0, `source correspondence incomplete. Required tools unavailable: ${unavailable.join(', ')}`);
  const toolchain = probes.map((probe) => probe.stdout.trim().split('\n')[0]);
  t.diagnostic(`source ${sha}; ${toolchain.join(', ')}`);
  const dir = mkdtempSync(join(tmpdir(), 'hex-acceptance-wasm-'));
  try {
    const archive = join(dir, 'source.tar');
    run('git', ['archive', '--output', archive, sha, 'cpp', 'third_party', 'wasm',
      'scripts/build-wasm.mjs', 'tools/ci/compiler-cache.mjs', 'tools/ci/wasm-inventory.mjs']);
    const builds = ['first', 'second'].map((name) => join(dir, name));
    for (const build of builds) {
      mkdirSync(build);
      run('tar', ['-xf', archive], build);
      run(process.execPath, ['scripts/build-wasm.mjs'], build);
    }
    const actual = {};
    const expected = {};
    for (const artifact of [wasmPath, wrapperPath]) {
      const committed = spawnSync('git', ['show', `${sha}:${artifact}`], { cwd: root, maxBuffer: 8 * 1024 * 1024 });
      assert.ifError(committed.error);
      assert.equal(committed.status, 0, committed.stderr.toString());
      const shipped = sha256(committed.stdout);
      const rebuilt = builds.map((build) => sha256(readFileSync(join(build, artifact))));
      t.diagnostic(`${artifact} sha256 shipped=${shipped} first=${rebuilt[0]} second=${rebuilt[1]}`);
      actual[artifact] = rebuilt;
      expected[artifact] = [shipped, shipped];
    }
    assert.deepEqual(actual, expected, `reproducible build correspondence for ${sha}`);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

const return42 = {
  words: new Uint32Array([0x52800540, 0xd65f03c0]), // mov w0, #42; ret
  funcName: 'ret42',
  baseAddr: 0x2000n,
};

test('shipped ARM64 IR v2 advertises emitter ID 1 and preserves its text through the bridge', async () => {
  const { getHexEngineExports } = await import(pathToFileURL(join(root, wrapperPath)));
  const { wasmDecompileArm64Function } = await import(pathToFileURL(join(root, 'js/core/hex-engine-bridge.js')));
  const ex = getHexEngineExports();
  assert.ok(ex, 'expected a live WASM instance');
  // The existing Objective-C golden fixture distinguishes the native C from
  // the legacy bridge's Objective-C signature and argument rewrite.
  const manifest = JSON.parse(readFileSync(join(root, 'tests/fixtures/decomp-golden/manifest.json'), 'utf8'));
  const fixture = manifest.functions.find(({ id }) => id === 'p09_objc_03_foo_cat_p');
  assert.ok(fixture, 'expected the repository Objective-C category fixture');
  const words = Uint32Array.from(fixture.words_hex, Number);
  const funcName = fixture.name;
  const baseAddr = BigInt(fixture.base);
  const name = new TextEncoder().encode(funcName);
  ex.hex_engine_scratch_reset();
  const wordsPtr = ex.hex_engine_scratch_alloc(words.byteLength);
  const namePtr = ex.hex_engine_scratch_alloc(name.byteLength);
  assert.ok(wordsPtr && namePtr);
  new Uint32Array(ex.memory.buffer, wordsPtr, words.length).set(words);
  new Uint8Array(ex.memory.buffer, namePtr, name.length).set(name);
  assert.equal(ex.hex_engine_decompile_arm64(wordsPtr, words.length, baseAddr, namePtr, name.length, 0), 0);
  const tier = ex.hex_engine_decompile_last_tier();
  const rawPointer = ex.hex_engine_decompile_get_text_ptr();
  const rawLength = ex.hex_engine_decompile_get_text_len();
  const raw = new TextDecoder().decode(new Uint8Array(ex.memory.buffer, rawPointer, rawLength));
  const rawEmitterId = ex.hex_engine_decompile_get_emitter_id();
  assert.match(raw, /return 7;/);

  const bridged = wasmDecompileArm64Function({ words, baseAddr, funcName, allowGeneralObjcWasm: true });
  assert.ok(bridged, 'expected ARM64 WASM to produce output');
  assert.deepEqual(
    { emitterId: rawEmitterId, bridgeEmitterId: bridged.emitterId, bridgeOutputUnchanged: bridged.pseudocode === raw },
    { emitterId: 1, bridgeEmitterId: 1, bridgeOutputUnchanged: true },
    `native tier ${tier} with regular bridge call`,
  );
});

test('an explicit typed prototype survives native ARM64 adoption', async () => {
  const { wasmDecompileArm64Function } = await import(pathToFileURL(join(root, 'js/core/hex-engine-bridge.js')));
  const result = wasmDecompileArm64Function({ ...return42, functionPrototype: { returnType: 'short' } });
  assert.ok(result, 'expected ARM64 WASM to produce output with the prototype');
  assert.match(result.pseudocode, /\b(?:short(?: int)?|int16_t)\s+ret42\s*\(void\)/);
  assert.match(result.pseudocode, /return 42;/);
  assert.equal(result.emitterId, 1, 'typed prototype must survive the native route that bypasses legacy text rewriting');
});
