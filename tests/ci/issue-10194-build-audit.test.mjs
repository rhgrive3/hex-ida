import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { EventEmitter } from 'node:events';
import { assertStandardGraph, assertPrivilegedGraph } from '../../scripts/auth-build-policy.mjs';
import { globToRegExp } from '../../scripts/accuracy-trigger-paths.mjs';
import { featureEntryModules, partitionDigest } from '../../scripts/accuracy-partition-cache-key.mjs';
import { resultKeys } from '../../scripts/accuracy-plan.mjs';
import { compilerCommand } from '../../tools/ci/compiler-cache.mjs';
import { parseCliArgs, rewriteIndexHtml, buildWebBundle } from '../../scripts/build-web.mjs';
import { protectedImportMetaPlugin, boundGraphSourcePlugin, readSignaturePack } from '../../scripts/build-userscript.mjs';
import { extractCiMetrics } from '../../scripts/verify-refine-metrics.mjs';
import { isGoldMatch } from '../../scripts/run-jev-realgame-eval.mjs';
import { checkInvariants, auditWorkers } from '../../scripts/bainary-test-audit.mjs';
import { REAL_CORPUS_SPECS, parseCliArgs as benchmarkArgs } from '../../scripts/benchmark-final-e2e.mjs';
import { readStableRepositoryFile } from '../../scripts/stable-repository-source.mjs';

const root = path.resolve(import.meta.dirname, '../..');
const read = file => fs.readFileSync(path.resolve(root, file), 'utf8');
const run = (...args) => spawnSync(process.execPath, args, { cwd: root, encoding: 'utf8' });
function directory(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'hex-10194-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

test('#10194 graph anchors use Windows case policy and foreign platform never skips realpath', t => {
  const inputs = Object.fromEntries(['parent-worker-runtime', 'parent-rpc', 'bootstrap-host']
    .map(name => ['JS/userscript/dev/' + name + '.js', {}]));
  const options = { repoRoot: 'C:/repo', platform: 'win32', realpathSync: file => file };
  assert.doesNotThrow(() => assertPrivilegedGraph({ inputs }, 'parent', options));
  assert.throws(() => assertPrivilegedGraph({ inputs }, 'parent', {
    ...options, realpathSync: file => file.replace('parent-rpc', 'other'),
  }), /required anchor/);
  const dir = directory(t);
  fs.symlinkSync(import.meta.filename, path.join(dir, 'alias.js'));
  assert.throws(() => assertStandardGraph({ inputs: { 'alias.js': {} } }, 'standard',
    { repoRoot: dir, platform: 'win32' }), /cannot establish source identity/);
});

test('#10194 accuracy globstar matches whole directories and dependencies include both quote styles', t => {
  const re = globToRegExp('js/a/**/b.js');
  assert.ok(re.test('js/a/b.js'));
  assert.ok(re.test('js/a/c/d/b.js'));
  assert.equal(re.test('js/a/notb.js'), false);
  const dir = directory(t);
  fs.mkdirSync(path.join(dir, 'tests'));
  fs.writeFileSync(path.join(dir, 'tests/accuracy-base.mjs'), `feature('a', () => import('./a.js'));
    feature("b", () => import('./b.js'));`);
  assert.deepEqual([...featureEntryModules(dir)], [['a', ['tests/a.js']], ['b', ['tests/b.js']]]);
  assert.throws(() => resultKeys({ digest: () => 'same', oracleInputHash: '' }), /oracle/);
  const opts = { digest: () => 'same', oracleInputHash: 'a'.repeat(64), oraclePythonVersion: '3.12.0' };
  assert.notDeepEqual(resultKeys({ ...opts, runnerArch: 'x64' }), resultKeys({ ...opts, runnerArch: 'arm64' }));
  const result = run('scripts/accuracy-plan.mjs', 'matrix', '--dir');
  assert.equal(result.status, 2);
  assert.match(result.stderr, /Usage:/);
});

test('#10194 path metadata retains 64-bit inodes like open file handles', async t => {
  const dir = directory(t);
  const file = path.join(dir, 'source.js');
  fs.writeFileSync(file, 'data');
  const precise = (_, options) => {
    assert.equal(options?.bigint, true);
    return fs.statSync(file, options);
  };
  const data = await readStableRepositoryFile('source.js', { rootDir: dir, statImpl: precise });
  assert.equal(data.toString(), 'data');
  assert.match(partitionDigest(dir, 'core', { fsImpl: { ...fs, lstatSync: precise },
    partitionFilesImpl: () => ['source.js'] }), /^[a-f\d]{64}$/);
});

test('#10194 compiler cache absolute paths are host-specific and cache keys include helpers', () => {
  const compile = (dir, platform) => compilerCommand('clang', ['-c', 'a.c'],
    { HEX_CI_CCACHE: '1', CCACHE_DIR: dir }, platform);
  assert.equal(compile('C:\\ccache', 'win32').command, 'ccache');
  for (const invalid of ['C:cache', 'C:\\src/..\\cache', '\\cache']) {
    assert.throws(() => compile(invalid, 'win32'), /absolute/);
  }
  assert.throws(() => compile('C:\\ccache', 'linux'), /absolute/);
  for (const name of ['pr-fast-gate', 'cross-binary-accuracy', 'cpp-native-tests', 'decompiler-quality']) {
    const lines = read('.github/workflows/' + name + '.yml').split('\n').filter(line => line.includes('key: hex-ccache-'));
    assert.ok(lines.length > 0);
    for (const line of lines) {
      assert.match(line, /tools\/ci\/compiler-cache\.mjs/);
      if (line.includes('ccache-wasm')) assert.match(line, /tools\/ci\/wasm-inventory\.mjs/);
    }
  }
  const version = JSON.parse(read('package.json')).devDependencies.playwright;
  assert.ok(read('.github/workflows/sandbox-security.yml').includes('-' + version + '-chromium-v1'));
});

test('#10194 toolchain artifact is within the exact attempt including fractional UTC seconds', () => {
  const check = (start, end, created) => {
    const timestamp = suffix => '2026-01-01T10:00:00' + suffix + 'Z';
    const artifact = { name: 'hex-toolchain-lock-published', expired: false, workflow_run: { id: 1, head_sha: 'head' },
      created_at: timestamp(created), digest: 'sha256:' + 'a'.repeat(64) };
    return spawnSync('jq', ['-ec', '--arg', 'started', timestamp(start), '--arg', 'completed', timestamp(end),
      '--arg', 'head', 'head', '--argjson', 'id', '1', '-f', 'tools/ci/toolchains/select-artifact.jq'],
    { cwd: root, input: JSON.stringify({ artifacts: [artifact] }) }).status;
  };
  assert.equal(check('', '.2', '.15'), 0);
  assert.equal(check('.1', '.10', '.1000'), 0);
  assert.equal(check('', '', ''), 0);
  assert.notEqual(check('.1', '.2', '.200001'), 0);
  assert.notEqual(check('.2', '.1', '.15'), 0);
});

test('#10194 retryable BuildKit marker must be a complete message', t => {
  const dir = directory(t);
  const docker = path.join(dir, 'docker');
  fs.writeFileSync(docker, `#!/bin/bash
case "$1" in
  image) echo ubuntu@sha256:$(printf '%064d' 1);;
  run) echo pkg > "$OUT/package-lock.txt"; printf '%064d' 1 > "$OUT/package-closure.sha256";;
  build) echo "$MESSAGE"; exit 1;;
esac
`, { mode: 0o755 });
  const runBuild = message => spawnSync('bash', ['tools/ci/toolchains/build-shadow.sh', dir, '20260101T000000Z'],
    { cwd: root, env: { ...process.env, PATH: dir + path.delimiter + process.env.PATH, OUT: dir, MESSAGE: message } });
  assert.equal(runBuild('2026-01-01T01:02:03.4Z #12 3.45s \x1b[31mHEX_SNAPSHOT_RETRYABLE\x1b[0m').status, 75);
  assert.equal(runBuild('ERROR: HEX_SNAPSHOT_RETRYABLE').status, 1);
});

test('#10194 module rewrites admit either order, reject empty root and preserve old bundles on failure', async t => {
  const dir = directory(t);
  assert.throws(() => parseCliArgs(['--root=']), /root/);
  const html = '<script src="./js/app.js" type="module"></script><script type="module" src="./js/ux.js"></script>';
  assert.equal(rewriteIndexHtml(html), html.replaceAll('./js/', './'));
  assert.throws(() => rewriteIndexHtml(html.replace('src=', 'data-src=')), /exactly 1/);
  fs.mkdirSync(path.join(dir, 'js'));
  for (const f of ['app', 'ux']) fs.writeFileSync(path.join(dir, 'js', f + '.js'), 'console.log(1);');
  fs.writeFileSync(path.join(dir, 'index.html'), html);
  const built = await buildWebBundle({ rootDir: dir });
  fs.writeFileSync(path.join(dir, 'index.html'), 'missing scripts');
  await assert.rejects(buildWebBundle({ rootDir: dir }), /exactly 1/);
  assert.equal(read(built.indexPath), rewriteIndexHtml(html));
  fs.mkdirSync(path.join(dir, 'scripts'));
  fs.writeFileSync(path.join(dir, 'scripts/keep'), 'source');
  await assert.rejects(buildWebBundle({ rootDir: dir, outDir: path.join(dir, 'scripts') }), /Refusing/);
  assert.equal(read(path.join(dir, 'scripts/keep')), 'source');
});

test('web build pins the same source from physical, linked and CRLF roots', async t => {
  const dir = directory(t);
  const physical = path.join(dir, 'project');
  fs.mkdirSync(path.join(physical, 'js'), { recursive: true });
  const index = '<script type="module" src="./js/app.js"></script><script type="module" src="./js/ux.js"></script>';
  fs.writeFileSync(path.join(physical, 'index.html'), index);
  fs.writeFileSync(path.join(physical, 'js/app.js'), 'export { sources } from "./sandbox.js";');
  fs.writeFileSync(path.join(physical, 'js/ux.js'), 'export const version = 1;');
  const sandboxPath = path.join(physical, 'js/sandbox.js');
  const names = ['binaryTransportBytes', 'createBinaryTransportNatives', 'workerProgram'];
  const declarations = names.map((name, i) => `function ${name}() {\n  // Preserve approved spelling.\n  return ${i};\n}`);
  const fixtures = names.map((name, i) => `\n${declarations[i]}\n/* @end-sandbox-source ${name} */\n`);
  const slots = names.map(name => '`${' + name + '.toString()}`');
  const lf = fixtures.join('') + `\nexport const sources = [${slots.join(', ')}];\n`;
  fs.writeFileSync(sandboxPath, lf);
  const linked = path.join(dir, 'linked-project');
  fs.symlinkSync(physical, linked, process.platform === 'win32' ? 'junction' : 'dir');

  for (const minify of [false, true]) {
    fs.writeFileSync(sandboxPath, lf);
    const settings = { minify, sourcemap: true };
    const normal = await buildWebBundle({ rootDir: physical, ...settings });
    const appPath = path.join(normal.outDir, 'app.js');
    const compiled = fs.readFileSync(appPath);
    const { sources } = await import('data:text/javascript;base64,' + compiled.toString('base64'));
    assert.deepEqual(sources, declarations);
    const viaLink = await buildWebBundle({ rootDir: linked, ...settings });
    assert.deepEqual(fs.readFileSync(path.join(viaLink.outDir, 'app.js')), compiled);
    assert.deepEqual(viaLink.manifest, normal.manifest);

    fs.writeFileSync(sandboxPath, lf.replaceAll('\n', '\r\n'));
    const fromCrlf = await buildWebBundle({ rootDir: linked, ...settings });
    assert.deepEqual(fs.readFileSync(path.join(fromCrlf.outDir, 'app.js')), compiled);
    assert.deepEqual(fromCrlf.manifest, normal.manifest);

    fs.writeFileSync(sandboxPath, lf.replace('/* @end-sandbox-source workerProgram */', ''));
    await assert.rejects(buildWebBundle({ rootDir: linked, ...settings }),
      /js\/sandbox\.js.*Invalid sandbox source boundaries: workerProgram/);
    assert.deepEqual(fs.readFileSync(appPath), compiled);
    assert.deepEqual(JSON.parse(fs.readFileSync(normal.manifestPath, 'utf8')), normal.manifest);
  }
});

test('#10194 default web output accepts shared builders and refuses unrelated files', async t => {
  const dir = directory(t);
  fs.mkdirSync(path.join(dir, 'js'));
  for (const f of ['app', 'ux']) fs.writeFileSync(path.join(dir, 'js', f + '.js'), 'console.log(1);');
  fs.writeFileSync(path.join(dir, 'index.html'),
    '<script src="./js/app.js" type="module"></script><script type="module" src="./js/ux.js"></script>');
  const out = path.join(dir, 'dist');
  for (const userscript of [false, true]) {
    for (const [name, schema] of [['til-hub', 'til-hub-manifest/v1'], ['hexsig-hub', 'hex-hexsig-hub/v1']]) {
      fs.mkdirSync(path.join(out, name), { recursive: true });
      fs.writeFileSync(path.join(out, name, 'manifest.json'), JSON.stringify({ schema }));
    }
    if (userscript) {
      for (const name of ['assets', '.runtime', 'userscript']) fs.mkdirSync(path.join(out, name));
      fs.writeFileSync(path.join(out, 'index.html'), 'old loader');
      fs.writeFileSync(path.join(out, 'runtime-manifest.json'), JSON.stringify({ buildId: 'a'.repeat(24) }));
    }
    fs.writeFileSync(path.join(out, 'keep'), 'unrelated');
    await assert.rejects(buildWebBundle({ rootDir: dir }), /Refusing/);
    assert.equal(read(path.join(out, 'keep')), 'unrelated');
    fs.unlinkSync(path.join(out, 'keep'));
    fs.renameSync(out, path.join(dir, 'other'));
    await assert.rejects(buildWebBundle({ rootDir: dir, outDir: path.join(dir, 'other') }), /Refusing/);
    fs.renameSync(path.join(dir, 'other'), out);
    const built = await buildWebBundle({ rootDir: dir });
    assert.equal(built.manifest.totals.entryCount, 2);
    fs.rmSync(out, { recursive: true });
  }
});

test('#10194 both userscript loaders rewrite expressions only and enforce pack containment', async t => {
  const dir = directory(t);
  const file = path.join(dir, 'entry.js');
  const source = '// import.meta.url\nconst s="import.meta.url", r=/import.meta.url/, t=`import.meta.url ${import.meta.url}`;';
  const input = source + '\nif (active) /import.meta.url/.test(input);'
    + '\nif (check(input)) /import.meta.url/.exec(input);'
    + '\nif (active) { work(); } /import.meta.url/.test(input);'
    + '\nif (active) { if (ok) {} } else {} /import.meta.url/.exec(input);'
    + '\nfor (let i; {} / import.meta.url.length / 2; ) {}'
    + '\nclass T { #do; f() { return class extends this.#do {} / import.meta.url.length / 2; } }'
    + '\nconst n = class extends λdo {} / import.meta.url.length / 2;'
    + '\nconst u = class extends \\u{3bb}do {} / import.meta.url.length / 2;'
    + '\nconst ratio = {} / import.meta.url.length / 2;'
    + '\nconst q = f(x) / import.meta.url.length / 2;';
  fs.writeFileSync(file, input);
  for (const plugin of [protectedImportMetaPlugin({ rootDir: dir }),
    boundGraphSourcePlugin({ rootDir: dir, rewriteImportMeta: true }).plugin]) {
    let load;
    plugin.setup({ onLoad: (_, cb) => { load = cb; } });
    assert.equal((await load({ path: file })).contents, input
      .replaceAll('/ import.meta.url.length', '/ "https://hex.invalid/entry.js".length')
      .replace('${import.meta.url}', '${"https://hex.invalid/entry.js"}'));
  }
  assert.throws(() => readSignaturePack(dir, '../outside.hsig1.gz'), /Invalid/);
  fs.symlinkSync(import.meta.filename, path.join(dir, 'alias.hsig1.gz'));
  await assert.rejects(readSignaturePack(dir, 'alias.hsig1.gz'), /escapes/);
});

test('#10194 symlinked build CLIs run, reject overlapping WASM and roll back a failed userscript', t => {
  const dir = directory(t);
  const link = file => {
    const alias = path.join(dir, 'alias-' + path.basename(file));
    fs.symlinkSync(path.resolve(root, file), alias);
    return alias;
  };
  assert.match(run(link('tools/ci/wasm-inventory.mjs')).stderr, /reference and candidate/);
  const til = link('scripts/build-til-hub.mjs');
  assert.equal(run(til, '--out').status, 2);
  assert.equal(run(til, '--out=').status, 2);
  // Only copy the entry points. Imports resolve via symlinks to production
  // dependencies. All output paths derive from the temporary project root.
  for (const folder of ['scripts', 'userscript', 'js/userscript', 'dist', '.runtime-build', '.wasm-build-tmp']) {
    fs.mkdirSync(path.join(dir, folder), { recursive: true });
  }
  for (const name of ['tools', 'node_modules']) fs.symlinkSync(path.join(root, name), path.join(dir, name));
  const dependencies = [...read('scripts/build-userscript.mjs').matchAll(/from '\.\/([\w.-]+\.mjs)'/g)].map(match => match[1]);
  for (const file of ['build-userscript.mjs', 'build-wasm.mjs', ...new Set(dependencies)]) {
    const from = path.join(root, 'scripts', file), to = path.join(dir, 'scripts', file);
    if (['build-wasm.mjs', 'build-userscript.mjs'].includes(file)) fs.copyFileSync(from, to);
    else fs.symlinkSync(from, to);
  }
  for (const file of ['userscript/hex.user.template.js', 'userscript/release-version.json', 'dist/old', '.runtime-build/old']) {
    fs.writeFileSync(path.join(dir, file), 'previous');
  }
  fs.writeFileSync(path.join(dir, '.wasm-build-tmp/owner'), 'active');
  const wasm = spawnSync(process.execPath, [link(path.join(dir, 'scripts/build-wasm.mjs'))],
    { encoding: 'utf8', env: { PATH: process.env.PATH } });
  assert.match(wasm.stderr, /EEXIST.*wasm-build-tmp/);
  assert.match(wasm.stderr, /Only if none is active, remove the stale directory/);
  assert.equal(read(path.join(dir, '.wasm-build-tmp/owner')), 'active');
  const stamp = path.join(dir, 'js/userscript/deployment-identity.generated.js');
  const previous = 'export const DEPLOYMENT_COMMIT = "' + 'a'.repeat(40) + '";\n';
  fs.writeFileSync(stamp, previous);
  const userscript = link(path.join(dir, 'scripts/build-userscript.mjs'));
  // REG-WORKERS-MAIN: a failed compiler download must stop before the
  // production bundle can consume the checked-in engine. No network in CI.
  fs.copyFileSync(path.join(root, 'scripts/workers-build-wasm.sh'), path.join(dir, 'scripts/workers-build-wasm.sh'));
  fs.writeFileSync(path.join(dir, 'curl'), '#!/bin/sh\necho download-blocked >&2\nexit 17\n', { mode: 0o755 });
  const workersBuild = branch => spawnSync(process.execPath, [userscript], {
    encoding: 'utf8', env: { PATH: dir + path.delimiter + process.env.PATH, WORKERS_CI: '1', WORKERS_CI_BRANCH: branch },
  });
  const blocked = workersBuild('main');
  assert.notEqual(blocked.status, 0);
  assert.match(blocked.stderr, /download-blocked/);
  assert.doesNotMatch(blocked.stderr, /ENOENT.*index\.html/);
  assert.equal(read(stamp), previous);
  assert.match(workersBuild('preview').stderr, /ENOENT.*index\.html/);
  const result = run(userscript);
  assert.notEqual(result.status, 0);
  assert.match(result.stderr, /ENOENT.*index\.html/);
  assert.equal(read(stamp), previous);
  fs.unlinkSync(stamp);
  assert.match(run(userscript).stderr, /ENOENT.*index\.html/);
  assert.equal(fs.existsSync(stamp), false);
  for (const file of ['dist/old', '.runtime-build/old']) assert.equal(read(path.join(dir, file)), 'previous');
});

test('#10194 a late TIL publication failure keeps the previous core pack', t => {
  const dir = directory(t);
  fs.mkdirSync(path.join(dir, 'manifest.json'));
  fs.writeFileSync(path.join(dir, 'core-til-lite.til1'), 'previous');
  const result = run('scripts/build-til-hub.mjs', '--out', dir);
  assert.match(result.stderr, /Refusing non-file TIL output/);
  assert.equal(read(path.join(dir, 'core-til-lite.til1')), 'previous');
  assert.deepEqual(fs.readdirSync(dir).sort(), ['core-til-lite.til1', 'manifest.json']);
});

test('#10194 audit counts unique call targets, and does not ingest a prior merge', t => {
  const check = text => checkInvariants('0x0', { insns: Array(13).fill({ mn: 'bl', target: 42 }) }, {}, text, '', {});
  assert.match(check('')[0].detail, /all 1 bl target/);
  assert.deepEqual(check('sub_2A();'), []);
  const dir = directory(t);
  const summary = path.join(dir, 'summary.json');
  fs.writeFileSync(path.join(dir, 'shard.json'), JSON.stringify({ total: 2, passed: 2, failed: 0, shardIndex: 0, shardTotal: 1, seed: 5, count: 2, sampleSize: 2, binarySha256: "a".repeat(64) }));
  const merge = (...args) => run('scripts/bainary-test-audit.mjs', '--merge', dir,
    '--json-out', summary, '--summary-md', path.join(dir, 'md/summary.md'), ...args);
  for (const flag of ['--count=oops', '--seed=NaN', '--workers=0']) assert.notEqual(merge(flag).status, 0);
  for (let i = 0; i < 2; i++) {
    assert.equal(merge().status, 0);
    assert.equal(JSON.parse(read(summary)).total, 2);
  }
});

test('#10194 a failed audit worker stops its peer before scratch removal', async () => {
  let scratch, stopped = false;
  const fork = (_, args) => {
    const child = new EventEmitter();
    const file = args.find(arg => arg.startsWith('--addrs-file=')).split('=')[1];
    scratch = path.dirname(file);
    if (file.endsWith('addrs-0.json')) queueMicrotask(() => child.emit('close', 1));
    child.kill = () => setImmediate(() => {
      stopped = fs.existsSync(file);
      child.emit('close', null, 'SIGKILL');
    });
    return child;
  };
  await assert.rejects(auditWorkers('unused', [[], []], fork), /Worker 0/);
  assert.equal(stopped, true);
  assert.equal(fs.existsSync(scratch), false);
});

test('#10194 refine gate rejects missing paths, impossible rates and implicit sibling evidence', t => {
  const cli = (...args) => run('scripts/verify-refine-metrics.mjs', '--skip-local', ...args);
  for (const flag of ['--ci-summary=', '--ci-summary']) assert.match(cli(flag).stderr, /requires a file path/);
  assert.equal(extractCiMetrics({ derived: { completeRate: 42 } }).completeRate, null);
  assert.equal(extractCiMetrics({ derived: { completeRate: 0.42 } }).completeRate, 42);
  const dir = directory(t);
  // #10196 simulate import.meta.main being unavailable without requiring
  // a second Node installation. A direct symlink must still fail closed.
  const oldNode = path.join(dir, 'legacy.mjs');
  fs.writeFileSync(oldNode, read('scripts/verify-refine-metrics.mjs').replace('import.meta.main ??', 'undefined ??'));
  fs.symlinkSync(oldNode, oldNode + '.mjs');
  assert.match(run(oldNode + '.mjs', '--skip-local', '--ci-summary').stderr, /requires a file path/);
  const primary = path.join(dir, 'metrics-summary.json'), diff = path.join(dir, 'diff-summary.json');
  fs.writeFileSync(primary, JSON.stringify({ completeRate: 100, minBucketCompleteRate: 100,
    castRatio: 1, gotoRatio: 1, bodyLineRatio: 1, pseudoStack: 0, stateMachineCount: 0,
    debugRawPtrOff: 0, registerLeakRatio: 0 }));
  fs.writeFileSync(diff, JSON.stringify({ uncompilable_hex: 0, mismatch: 0, hex_only_crashes: 0 }));
  assert.notEqual(cli('--ci-summary', primary).status, 0);
  assert.equal(cli('--ci-summary', primary, '--diff-summary', diff).status, 0);
});

test('#10194 JEV requires nonempty labels and the benchmark identifies the actual stripped ELF', () => {
  assert.equal(isGoldMatch({}, {}), false);
  assert.equal(isGoldMatch({ name: 'x' }, { alternatives: [{ field: 'x' }] }), false);
  assert.equal(isGoldMatch({ className: 'C', name: 'f' }, { class: 'C', field: 'f' }), true);
  const empty = spawnSync(process.execPath, ['--input-type=module', '-e',
    "import {REPORT_DIR} from './scripts/run-jev-realgame-eval.mjs'; console.log(REPORT_DIR)"],
  { cwd: root, env: { ...process.env, HEX_JEV_HOLDOUT_DIR: '' }, encoding: 'utf8' });
  assert.match(empty.stdout, /jev-real-game-freeform-holdout/);
  assert.throws(() => benchmarkArgs(['--rounds=1junk']), /Invalid benchmark/);
  assert.deepEqual(benchmarkArgs(['--rounds=1']), { rounds: 1, wasm7Iters: 20 });
  const fixture = REAL_CORPUS_SPECS.find(spec => spec.file?.endsWith('holdout.stripped.elf'));
  assert.equal(fs.readFileSync(path.join(root, fixture.file)).readUInt16LE(18), 183);
  assert.equal(fixture.id, 'arm64-stripped-elf');
});

test('#10196 audit merge rejects missing, duplicate and incompatible shard reports', t => {
  const dir = directory(t);
  const write = (name, shardIndex, shardTotal = 2, seed = 5, count = 2, sampleSize = 2, total = 1, binarySha256 = 'a'.repeat(64)) => fs.writeFileSync(path.join(dir, name), JSON.stringify({
    total, passed: total, failed: 0, shardIndex, shardTotal, seed, count, sampleSize, binarySha256,
  }));
  const merge = () => run('scripts/bainary-test-audit.mjs', '--merge', dir, '--strict');
  write('shard-0.json', 0);
  assert.notEqual(merge().status, 0);
  for (const bad of [[0], [2], [1, 3], [1, 2, 6], [1, 2, 5, 1, 1, 0], [1, 2, 5, 3], [1, 2, 5, 2, 2, 0], [1, 2, 5, 2, 2, 1, 'b'.repeat(64)]]) {
    write('shard-1.json', ...bad);
    assert.notEqual(merge().status, 0);
  }
  write('shard-1.json', 1);
  assert.equal(merge().status, 0);
});
