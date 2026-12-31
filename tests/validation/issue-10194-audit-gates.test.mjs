import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { parseCheckSteps, runCheckParallel } from '../../scripts/run-check-parallel.mjs';
import { scanWasmMemoryGrow } from '../../tools/validation/wasm-memory-access.mjs';
import { runPhase12Tests } from '../phase12/run.mjs';
import { evaluateTypecheckRatchet } from '../../tools/validation/typecheck-ratchet.mjs';
import { discoverTestFiles, publishRegistryBaseline } from '../../tools/validation/test-registry-check.mjs';

const root = fileURLToPath(new URL('../../', import.meta.url));
function temp(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'audit gates '));
  t.after(() => fs.rmSync(dir, {recursive:true, force:true}));
  return dir;
}
function run(file, args, input = '') {
  return spawnSync(process.execPath, [file,...args], {cwd:root, input, encoding:'utf8'});
}

test('#10194 TEST-003 empty Phase 12 selection fails', async t => {
  await assert.rejects(runPhase12Tests([], { root:temp(t) }), /no tests/);
});

test('#10194 TEST-007 discover JavaScript tests across module formats', t => {
  const dir = temp(t);
  fs.mkdirSync(path.join(dir,'tests'));
  const files = ['tests/a.test.js','tests/b.test.cjs','tests/c.test.mjs'];
  for (const file of files) fs.writeFileSync(path.join(dir,file), '');
  assert.deepEqual(discoverTestFiles(dir), files);
});

test('#10194 TEST-R9-001/002 missing evidence and suppressions cannot replace the baseline', t => {
  const dir = temp(t);
  fs.mkdirSync(path.join(dir,'js'));
  const file = 'js/a.js';
  const baseline = path.join(dir,'baseline.json');
  const original = JSON.stringify({files:{[file]:1}});
  fs.writeFileSync(baseline, original);
  fs.writeFileSync(path.join(dir,file), '// @ts-check\n');
  const cli = 'tools/validation/typecheck-ratchet.mjs';
  const args = ['--root',dir,'--baseline',baseline];
  const diag = 'js/a.js(1,1): error TS1234: example\n';
  assert.equal(run(cli,args,diag).status,0);
  assert.equal(run(cli,args).status,1);
  fs.writeFileSync(path.join(dir,file), '// @ts-nocheck\n// @ts-ignore\n');
  assert.equal(run(cli,[...args,'--update-baseline'],diag).status,1);
  assert.equal(fs.readFileSync(baseline,'utf8'),original);
  const globalErrors = Object.freeze([]);
  assert.equal(evaluateTypecheckRatchet({repoRoot:dir,targetFiles:[file],baseline:JSON.parse(original),errorCounts:new Map(),globalErrors}).ok,false);
});

test('#10194 TEST-R9-004 registry CLI rejects incomplete and invalid selections', () => {
  for (const args of [['--lane','missing'],['--lane'],['--jobs','2oops'],['--timeout-ms','-1']]) {
    assert.equal(run('tools/validation/run-registry.mjs',['--list',...args]).status,2);
  }
});

test('#10194 TEST-R7-002 timing CLI runs under paths with spaces', t => {
  const script = path.join(temp(t),'build timings.mjs');
  fs.copyFileSync(path.join(root,'tools/validation/build-registry-timings.mjs'),script);
  assert.equal(run(script,[]).status,2);
});

import { verificationPassed } from '../phase4/verification/oracles.mjs';
import { createBatchParser } from '../../tools/validation/run-registry.mjs';

test('#10194 TEST-R2-001 assertion-only failures fail verification', () => {
  const pass = {verificationCases:[{status:'pass'}],rawFailures:{count:0}};
  assert.equal(verificationPassed(pass),true);
  assert.equal(verificationPassed({...pass, verificationCases:[{status:'fail'}]}),false);
  assert.equal(verificationPassed({...pass, rawFailures:{count:1}}),false);
});

test('#10194 TEST-005 batch budget advances for either event order, even in mixed chunks', () => {
  const parser = createBatchParser();
  const event = (k,file) => '\x01HEXBATCH '+JSON.stringify({k,file})+'\n';
  assert.equal(parser.feed(event('file','a')),false);
  assert.equal(parser.feed(event('summary','a')+event('file','b')),true);
  assert.equal(parser.feed(event('summary','c')+event('file','c')),true);
});

test('#10196 publish registry baseline atomically and clean up failed writes', t => {
  const dir = temp(t), out = path.join(dir, 'baseline.json');
  fs.writeFileSync(out, 'previous');
  const rename = fs.renameSync;
  try {
    fs.renameSync = () => { throw new Error('interrupted'); };
    assert.throws(() => publishRegistryBaseline(out, {}), /interrupted/);
  } finally {
    fs.renameSync = rename;
  }
  assert.equal(fs.readFileSync(out, 'utf8'), 'previous');
  assert.deepEqual(fs.readdirSync(dir), ['baseline.json']);
  publishRegistryBaseline(out, { files: [] });
  assert.deepEqual(JSON.parse(fs.readFileSync(out, 'utf8')), { files: [] });
});

test('REG-CHECK-EMPTY-STEP rejects malformed chains before running any command', async t => {
  const runCommand = t.mock.fn(async () => ({ ok: true, durationMs: 0 }));
  for (const checkScript of ['&& npm test', 'npm test &&', 'npm test &&  && npm run lint']) {
    await assert.rejects(runCheckParallel({ checkScript, runCommand }), /empty command/);
  }
  assert.equal(runCommand.mock.callCount(), 0);
  assert.deepEqual(parseCheckSteps('echo "&&" && npm test'), ['echo "&&"', 'npm test']);
});

test('REG-LINT-SCRIPTS rejects syntax errors in development scripts and missing source roots', t => {
  const dir = temp(t);
  for (const sub of ['tests', 'js', 'tools/validation', 'scripts']) fs.mkdirSync(path.join(dir, sub), { recursive: true });
  const lint = path.join(dir, 'tests/check.mjs');
  fs.copyFileSync(path.join(root, 'tests/check.mjs'), lint);
  const file = path.join(dir, 'scripts/helper.mjs');
  fs.writeFileSync(file, 'export const broken = ;');
  const invalid = run(lint, []);
  assert.equal(invalid.status, 1);
  assert.match(invalid.stderr, /helper\.mjs/);
  fs.writeFileSync(file, 'export const fixed = 1;');
  assert.equal(run(lint, []).status, 0);
  fs.rmdirSync(path.join(dir, 'js'));
  assert.equal(run(lint, []).status, 1);
});

test('REG-TSC-PIN refuses a stale compiler even when it reports success', t => {
  const dir = temp(t);
  const write = (file, text) => {
    fs.mkdirSync(path.dirname(path.join(dir, file)), { recursive: true });
    fs.writeFileSync(path.join(dir, file), text, { mode: 0o755 });
  };
  write('js/a.js', '// @ts-check\n');
  write('tsconfig.check.json', '{}');
  write('baseline.json', '{"files":{"js/a.js":0}}');
  write('package.json', '{"devDependencies":{"typescript":"7.1.2"}}');
  write('node_modules/typescript/package.json', '{"version":"7.0.2"}');
  write('node_modules/.bin/tsc', '#!/usr/bin/env node\nprocess.exit(0);');
  write('node_modules/typescript/bin/tsc', 'if (process.argv[2] === "--version") console.log("Version 7.1.2");');
  const check = () => run('tools/validation/typecheck-ratchet.mjs', ['--root', dir, '--baseline', 'baseline.json', '--run']);
  const result = check();
  assert.equal(result.status, 1);
  assert.match(result.stderr, /7\.1\.2.*7\.0\.2/);
  write('node_modules/typescript/package.json', '{"version":"7.1.2"}');
  assert.equal(check().status, 0);
});

test('REG-TSC-COUNTS invalid allowances and an empty scan cannot count as improvements', t => {
  const repoRoot = temp(t);
  const file = 'js/a.js';
  fs.mkdirSync(path.join(repoRoot, 'js'));
  fs.writeFileSync(path.join(repoRoot, file), '// @ts-check\n');
  const check = (count, targetFiles = [file]) => evaluateTypecheckRatchet({
    repoRoot, targetFiles, baseline: { files: { [file]: count } },
    errorCounts: new Map(targetFiles.map(f => [f, 1])),
  });
  assert.equal(check(1).ok, true);
  for (const bad of ['oops', '1', 1.5, -1, null]) {
    assert.match(check(bad).globalErrors.join('\n'), /invalid.*js\/a\.js/i);
  }
  assert.equal(check(1, []).ok, false);
});

test('REG-WASM-GROW detects memory aliases, indirect calls and computed access in executable code', t => {
  const dir = temp(t);
  fs.mkdirSync(path.join(dir, 'js/core'), { recursive: true });
  fs.writeFileSync(path.join(dir, 'js/core/wasm-page-broker.js'), 'memory.grow(1);');
  fs.writeFileSync(path.join(dir, 'js/caller.js'), [
    'const m = ex.memory;',
    'm /* resize */ .grow(1);',
    'ex.memory?.["grow"]?.(1);',
    'Reflect.apply(WebAssembly.Memory.prototype.grow, m, [1]);',
    'const { grow: resize } = m; resize.call(m, 1);',
    'const { memory: other } = ex; Reflect.apply(other.grow, other, [1]);',
    'const url = "https://example.org"; memory.grow(1);',
    'memory /* comment */',
    '  .grow(1);',
    'const pages = new WebAssembly.Memory({initial: 1}); pages.grow(1);',
    'let alias; alias = m; const resizeAgain = alias.grow.bind(alias);',
    'ex.memory["gr\\u006fw"](1);',
  ].join('\n'));
  fs.writeFileSync(path.join(dir, 'js/second.mjs'), "ex['memory']['grow'](1);");
  const hits = scanWasmMemoryGrow(dir).violations;
  assert.deepEqual(hits.map(v => [v.file, v.line]), [
    ...[2, 3, 4, 5, 6, 7, 9, 10, 11, 12].map(line => ['js/caller.js', line]),
    ['js/second.mjs', 1],
  ]);
});

test('REG-WASM-GROW ignores examples, other objects and feature detection', t => {
  const dir = temp(t);
  fs.mkdirSync(path.join(dir, 'js'));
  fs.writeFileSync(path.join(dir, 'js/clean.js'), [
    '/* memory.grow(1); */',
    'const example = "memory.grow(2)";',
    'const text = `memory.grow(3)`;',
    'const pattern = /memory.grow(4)/;',
    'if (typeof ex.memory.grow === "function") garden.grow(1);',
    'const m = ex.memory; function update(m) { m.grow(1); }',
  ].join('\n'));
  assert.deepEqual(scanWasmMemoryGrow(dir).violations, []);
});

test('REG-WASM-INPUT rejects missing, empty and unparseable JS inputs', t => {
  const dir = temp(t);
  assert.throws(() => scanWasmMemoryGrow(dir), /js/);
  fs.mkdirSync(path.join(dir, 'js'));
  assert.throws(() => scanWasmMemoryGrow(dir), /no .*files/i);
  fs.writeFileSync(path.join(dir, 'js/broken.js'), 'const broken = ;');
  assert.throws(() => scanWasmMemoryGrow(dir), /broken\.js/);
});

test('REG-WASM-PRIVATE private memory fields and reassigned aliases follow the receiver', t => {
  const dir = temp(t);
  fs.mkdirSync(path.join(dir, 'js'));
  fs.writeFileSync(path.join(dir, 'js/calls.js'), [
    'class Heap { #memory = new WebAssembly.Memory({ initial: 1 }); grow() { this.#memory.grow(1); } }',
    'class Yard { #garden = garden; grow() { this.#garden.grow(); } }',
    'let m = ex.memory; m = garden; m.grow();',
    'm = ex.memory; m.grow(1);',
    'm = m.grow.bind(m);',
  ].join('\n'));
  assert.deepEqual(scanWasmMemoryGrow(dir).violations.map(v => v.line), [1, 4, 5]);
});

test('REG-TSC-NATIVE the pinned wrapper must launch a matching compiler', t => {
  const dir = temp(t);
  const write = (file, text) => {
    fs.mkdirSync(path.dirname(path.join(dir, file)), { recursive: true });
    fs.writeFileSync(path.join(dir, file), text, { mode: 0o755 });
  };
  write('js/a.js', '// @ts-check\n');
  write('tsconfig.check.json', '{}');
  write('baseline.json', '{"files":{"js/a.js":0}}');
  write('package.json', '{"devDependencies":{"typescript":"7.1.2"}}');
  write('node_modules/typescript/package.json', '{"version":"7.1.2"}');
  write('node_modules/typescript/bin/tsc', 'require("../../@typescript/typescript-linux-x64/lib/tsc");');
  const check = (version, status) => {
    write('node_modules/@typescript/typescript-linux-x64/lib/tsc',
      `if (process.argv[2] === "--version") { console.log("Version ${version}"); process.exit(${status}); }
       require("node:fs").writeFileSync("checked", "yes");`);
    return run('tools/validation/typecheck-ratchet.mjs', ['--root', dir, '--baseline', 'baseline.json', '--run']);
  };
  for (const [version, status] of [['7.0.2', 0], ['7.1.20', 0], ['7.1.2', 1]]) {
    const result = check(version, status);
    assert.equal(result.status, 1);
    assert.match(result.stderr, /compiler version/i);
    assert.equal(fs.existsSync(path.join(dir, 'checked')), false);
  }
  assert.equal(check('7.1.2', 0).status, 0);
  assert.equal(fs.readFileSync(path.join(dir, 'checked'), 'utf8'), 'yes');
});

test('REG-LINT-CJS parses CommonJS helpers using the Node wrapper syntax goal', t => {
  const dir = temp(t);
  for (const sub of ['tests', 'js', 'tools/validation', 'scripts']) fs.mkdirSync(path.join(dir, sub), { recursive: true });
  const lint = path.join(dir, 'tests/check.mjs');
  fs.copyFileSync(path.join(root, 'tests/check.mjs'), lint);
  const file = path.join(dir, 'scripts/helper.cjs');
  fs.writeFileSync(file, 'const broken = ;');
  const bad = run(lint, []);
  assert.equal(bad.status, 1);
  assert.match(bad.stderr, /helper\.cjs/);
  fs.writeFileSync(file, 'if (module.parent) return; module.exports = require("node:fs");');
  assert.equal(run(lint, []).status, 0);
  fs.writeFileSync(file, 'export const esm = 1;');
  assert.equal(run(lint, []).status, 1);
});

test('REG-WASM-FLOW tracks lexical bindings across branch arms and joins', t => {
  const dir = temp(t);
  fs.mkdirSync(path.join(dir, 'js'));
  const lines = [
    'let m = ex.memory; if (useGarden) m = garden; else m.grow(1);',
    'm.grow(1);',
    'if (flag) m = garden; else m = tree; m.grow();',
    'if (flag) { m = ex.memory; } m.grow(1);',
    '{ const m = garden; m.grow(); } m.grow(1);',
    'm ||= garden; m.grow(1);',
    'm = garden; m ||= ex.memory; m.grow(1);',
    'm = garden; ({memory: m} = ex); m.grow(1);',
    'm = garden; if (flag) m = ex.memory; else m.grow();',
    'm.grow(1);',
    'const { memory } = ex; memory.grow(1);',
    '{ const memory = garden; memory.grow(); }',
    'm = ex.memory; flag && (m = garden); m.grow(1);',
    'm = ex.memory; flag ? m = garden : m.grow(1);',
    'm = ex.memory; m = unknown(); m.grow(1);',
    '{ m = garden; } m.grow();',
    'm = flag ? garden : ex.memory; m.grow(1);',
    'function local(m) { m.grow(); }',
    'while (flag) m = garden; m.grow(1);',
    'switch (flag) { case 1: m = garden; break; default: m.grow(1); }',
    'function repeated() { var x = ex.memory; var x; x.grow(1); }',
    'function opaque() { const memory = getMemory(); memory.grow(1); }',
    'const { _memory: pages } = ex; pages.grow(1);',
  ];
  fs.writeFileSync(path.join(dir, 'js/flow.js'), lines.join('\n'));
  assert.deepEqual(scanWasmMemoryGrow(dir).violations.map(v => v.line),
    [1, 2, 4, 5, 6, 7, 8, 10, 11, 13, 14, 15, 17, 19, 20, 21, 22, 23]);
});

test('REG-WASM-FIELD private fields use initializer and write evidence within their class', t => {
  const dir = temp(t);
  fs.mkdirSync(path.join(dir, 'js'));
  fs.writeFileSync(path.join(dir, 'js/fields.js'), [
    'class Yard { #memory = { grow() {} }; tend() { this.#memory.grow(); } }',
    'class Heap { #memory = new WebAssembly.Memory({initial:1}); inc() { this.#memory.grow(1); } }',
    'class Swapped { #memory = { grow() {} }; inc() { this.#memory.grow(1); } set(ex) { this.#memory = ex.memory; } }',
    'class Known { #memory = { grow() {} }; reset() { this.#memory = { grow() {} }; } tend() { this.#memory.grow(); } }',
    'class Assigned { #memory; set() { this.#memory = new WebAssembly.Memory({initial:1}); } inc() { this.#memory.grow(1); } }',
    'class Other { #heap = new WebAssembly.Memory({initial:1}); inc() { this.#heap.grow(1); } }',
    'class Opaque { #memory; inc() { this.#memory.grow(1); } }',
  ].join('\n'));
  assert.deepEqual(scanWasmMemoryGrow(dir).violations.map(v => v.line), [2, 3, 5, 6, 7]);
});

function growthCases(t, cases) {
  const dir = temp(t);
  fs.mkdirSync(path.join(dir, 'js'));
  const lines = cases.map(([, code], i) => 'function probe' + i + '(){' + code + '}');
  fs.writeFileSync(path.join(dir, 'js/probes.js'), lines.join('\n'));
  assert.deepEqual(scanWasmMemoryGrow(dir).violations.map(v => v.line),
    cases.flatMap(([expected], i) => expected ? [i + 1] : []));
}

test('REG-WASM-EXCEPT joins possible throws, catch exits and finally overwrites', t => {
  growthCases(t, [
    [true, 'let m=ex.memory; try { mightThrow(); m=garden; } catch { m.grow(1); }'],
    [true, 'let m=garden; try { m=ex.memory; mightThrow(); m=garden; } catch { m.grow(1); }'],
    [true, 'let m=ex.memory; try { mightThrow(); } catch { m=garden; } m.grow(1);'],
    [true, 'let m=ex.memory; try { mightThrow(); m=garden; } finally { m.grow(1); }'],
    [true, 'let m=garden; try { m=ex.memory; return; } finally { m.grow(1); }'],
    [false, 'let m=ex.memory; try { mightThrow(); } finally { m=garden; } m.grow();'],
    [false, 'let m=ex.memory; try { m=garden; throw 0; } catch { m.grow(); }'],
  ]);
});

test('REG-WASM-LOOP visits updates after the body and iterates reachable back edges', t => {
  growthCases(t, [
    [true, 'let m=ex.memory; for(let i=0;i<1;m=garden,i++){m.grow(1);}'],
    [true, 'let m=garden; for(let i=0;i<2;i++){m.grow(1);m=ex.memory;}'],
    [true, 'let m=garden, n=garden; while(flag){m.grow(1);m=n;n=ex.memory;continue;}'],
    [true, 'let m=garden; do { m.grow(1); m=ex.memory; } while(flag);'],
    [true, 'let m=garden; for(const x in obj){ m.grow(1); m=ex.memory; }'],
    [true, 'let m=garden; for(const x of list){ m.grow(1); m=ex.memory; }'],
    [true, 'let m=garden; for(;;){ m=ex.memory; break; } m.grow(1);'],
    [false, 'let m=ex.memory; do { m=garden; } while(flag); m.grow();'],
    [false, 'let m=garden; for(;;m=ex.memory){ m.grow(); break; }'],
  ]);
});

test('REG-WASM-CAPTURE evaluates captured reads and local writes in the caller state', t => {
  growthCases(t, [
    [true, 'function inc(){m.grow(1);} const m=ex.memory; inc();'],
    [true, 'let m=garden; function set(){m=ex.memory;} set(); m.grow(1);'],
    [true, 'let m=garden; const set=()=>{m=ex.memory;}; set(); m.grow(1);'],
    [true, 'let m=garden; function set(){m=ex.memory;} unknown(set); m.grow(1);'],
    [true, 'let m=garden; function set(){m=ex.memory;} register(set); m=garden; trigger(); m.grow(1);'],
    [true, 'let m=garden; const inc=()=>m.grow(1); m=ex.memory; register(inc);'],
    [true, 'let m=garden; function inc(){m.grow(1);} register(inc); m=ex.memory;'],
    [true, 'function inc(p){ p.grow(1); } inc(ex.memory);'],
    [false, 'let m=ex.memory; function reset(){m=garden;} reset(); m.grow();'],
    [false, 'let m=garden; function unused(){m=ex.memory;} m.grow();'],
    [false, 'let m=ex.memory; function inc(){m.grow();} m=garden; inc();'],
  ]);
});

test('REG-WASM-PATTERN carries element, default, computed key and private write provenance', t => {
  growthCases(t, [
    [true, 'const [m]=[ex.memory]; m.grow(1);'],
    [true, 'let m=garden; ({m=ex.memory}={}); m.grow(1);'],
    [true, "const {['grow']: inc}=ex.memory;"],
    [true, "const {['memory']: m}=ex; m.grow(1);"],
    [true, 'let m; [m=ex.memory]=[]; m.grow(1);'],
    [true, 'const {m=ex.memory}={}; m.grow(1);'],
    [true, 'class Heap{#heap; inc(){this.#heap.grow(1);} constructor(){const pages=ex.memory; this.#heap=pages;}}'],
    [true, 'const slots=[ex.memory]; const [m]=slots; m.grow(1);'],
    [false, 'const [m]=[garden,ex.memory]; m.grow();'],
    [false, "const {['grow']: inc}=garden;"],
    [false, 'const {m=ex.memory}={m:garden}; m.grow();'],
  ]);
});

test('REG-WASM-SWITCH joins only reachable exits and preserves known ordinary fields', t => {
  growthCases(t, [
    [false, 'let m=ex.memory; switch(flag){case 1:m=garden;break;default:m=garden;} m.grow();'],
    [false, 'const garden={grow(){}}; class Yard{#memory=garden;tend(){this.#memory.grow();}}'],
    [false, 'const garden={grow(){}}; class Yard{#memory; tend(){this.#memory.grow();} constructor(){this.#memory=garden;}}'],
    [false, 'let m=ex.memory; switch(flag){case 1:break;default:return;} m=garden; m.grow();'],
    [true, 'let m=ex.memory; switch(flag){case 1:m=garden;break;} m.grow(1);'],
    [true, 'let m=garden; switch(flag){case 1:m=ex.memory; break; default:m=garden;} m.grow(1);'],
    [true, 'let m=garden; switch(flag){case 1:m=ex.memory; default:m.grow(1);}'],
    [true, 'const plant={grow(){}}; class Yard{#memory=plant; set(){this.#memory=ex.memory;} inc(){this.#memory.grow(1);}}'],
  ]);
});

test('REG-WASM-LABEL routes labeled breaks and continues to their targets', t => {
  growthCases(t, [
    [true, 'done: { break done; } ex.memory.grow(1);'],
    [true, 'let m={grow(){}}; outer: for(let i=0;i<2;i++,m=ex.memory){m.grow(1);for(;;){continue outer;}}'],
    [true, 'let m=ex.memory; out: for(;;){switch(x){default:break out;} m=garden;} m.grow(1);'],
    [false, 'out: { for(;;){break out;} ex.memory.grow(1); }'],
    [false, 'out: for(;;){for(;;){continue out;} ex.memory.grow(1);}'],
  ]);
});

test('REG-WASM-HERITAGE evaluates extends and computed class keys in the outer state', t => {
  growthCases(t, [
    [true, 'class Patch extends base(ex.memory.grow(1)) {}'],
    [true, 'const Patch=class { [ex.memory.grow(1)](){} };'],
    [true, 'let m=garden; class Patch extends base(m=ex.memory) {} m.grow(1);'],
    [false, 'class Yard extends base(garden.grow()) { [garden.grow()](){} }'],
  ]);
});

test('REG-WASM-THROWN catches throwing operators after operands and binds explicit values', t => {
  growthCases(t, [
    [true, "let m=ex.memory; try {'x' in null; m={grow(){}};} catch {m.grow(1);}"],
    [true, 'try {throw ex.memory;} catch(pages) {pages.grow(1);}'],
    [true, 'let m=garden; try {(m=ex.memory) instanceof null; m=garden;} catch {m.grow(1);}'],
    [true, 'function fail(){throw ex.memory;} try{fail();}catch(m){m.grow(1);}'],
    [true, 'try{try {throw ex.memory;} finally {tick();}} catch(m) {m.grow(1);}'],
    [false, 'try {throw {grow(){}};} catch(pages) {pages.grow();}'],
    [false, 'let m=ex.memory; try {(m=garden) in null;} catch {m.grow();}'],
  ]);
});

test('REG-WASM-VALUES joins possible callees, default arguments and return values', t => {
  growthCases(t, [
    [true, 'let m=ex.memory; let f=()=>m.grow(1); if(flag){f=()=>{};}else{f();} m={grow(){}};'],
    [true, 'let m=ex.memory; let f=()=>m.grow(1); if(flag)f=()=>{}; f(); m=garden;'],
    [true, 'function inc(p=ex.memory){p.grow(1);} inc(undefined);'],
    [true, 'function inc(p=ex.memory){p.grow(1);} inc(flag ? undefined : garden);'],
    [true, 'function getPages(){return ex.memory;} getPages().grow(1);'],
    [true, 'const identity=x=>x; identity(ex.memory).grow(1);'],
    [true, 'function get(){if(flag)return ex.memory; return garden;} get().grow(1);'],
    [true, 'function make(){return ()=>ex.memory;} make()().grow(1);'],
    [false, 'function inc(p=ex.memory){p.grow();} inc({grow(){}});'],
    [false, 'function get(){return {grow(){}};} get().grow();'],
  ]);
});

test('REG-WASM-REST snapshots array and object rest values and joins branch shapes', t => {
  growthCases(t, [
    [true, 'const [,...rest]=[null,ex.memory]; const [m]=rest; m.grow(1);'],
    [true, 'const {other,...rest}={other:0,pages:ex.memory}; const {pages}=rest; pages.grow(1);'],
    [true, 'let a=[ex.memory]; if(flag)a=[garden]; const [m]=a; m.grow(1);'],
    [true, 'let m=ex.memory; const a={m}; m=garden; const {m:p}=a; p.grow(1);'],
    [true, 'let rest; [,...rest]=[null,ex.memory]; rest[0].grow(1);'],
    [false, 'const [,...rest]=[ex.memory,garden]; const [m]=rest; m.grow();'],
    [false, 'const {pages,...rest}={pages:ex.memory}; const {pages:m}=rest; m.grow();'],
  ]);
});

test('REG-WASM-SELECT uses known property values before memory name hints', t => {
  growthCases(t, [
    [false, 'const garden={grow(){}}; const {memory:m}={memory:garden}; m.grow();'],
    [false, 'const o={memory:{grow(){}}}; o.memory.grow();'],
    [true, 'const {memory:m}=ex; m.grow(1);'],
    [true, 'const {memory:m}={memory:ex.memory}; m.grow(1);'],
  ]);
});

test('REG-WASM-RECURSE recursive calls terminate and report one reachable site', t => {
  growthCases(t, [
    [true, 'function f(){if(flag)f();else ex.memory.grow(1);} f();'],
    [false, 'function f(){if(flag)f();else garden.grow();} f();'],
  ]);
});

test('REG-WASM-INSTANCE defers instance field writes but applies static initialization', t => {
  growthCases(t, [
    [true, 'let m=ex.memory; class C { field=(m=garden); } m.grow(1);'],
    [false, 'let m=ex.memory; class C { static field=(m=garden); } m.grow();'],
    [true, 'class C { field=ex.memory.grow(1); }'],
    [false, 'let m=garden; class C { field=(m=ex.memory); } m.grow();'],
    [true, 'let m=garden; class C { field=(m=ex.memory); } new C(); m.grow(1);'],
  ]);
});

test('REG-WASM-INVALID invalid destructuring and heritage take only the exceptional edge', t => {
  growthCases(t, [
    [true, 'let m=ex.memory; try {const {key}=null; m=garden;} catch {m.grow(1);}'],
    [true, 'let m=ex.memory; try {class C extends 1 {} m=garden;} catch {m.grow(1);}'],
    [true, 'let m=ex.memory; try {const [x]=undefined; m=garden;} catch {m.grow(1);}'],
    [false, 'try {const {key}=null; ex.memory.grow(1);} catch {}'],
    [false, 'try {class C extends 1 {static x=ex.memory.grow(1);} ex.memory.grow(1);} catch {}'],
    [true, 'class C extends null {} ex.memory.grow(1);'],
  ]);
});

test('REG-WASM-SPREAD expands ordered arguments and array elements, including unknown offsets', t => {
  growthCases(t, [
    [true, 'function inc(p){p.grow(1);} inc(...[ex.memory]);'],
    [true, 'const [,...rest]=[null,...[ex.memory]]; rest[0].grow(1);'],
    [true, 'const a=[garden,ex.memory]; function inc(x,p){p.grow(1);} inc(...a);'],
    [true, 'function inc(x,p){p.grow(1);} inc(...unknown,ex.memory);'],
    [true, 'const a=[...unknown,ex.memory]; a[2].grow(1);'],
    [false, 'function inc(p){p.grow();} inc(...[garden,ex.memory]);'],
    [false, 'const [,...rest]=[ex.memory,...[garden]]; rest[0].grow();'],
  ]);
});

test('REG-WASM-CLOSURE later calls do not overwrite earlier captures', t => {
  growthCases(t, [
    [true, 'function capture(x){return ()=>x;} const a=capture(ex.memory); capture(garden); a().grow(1);'],
    [true, 'function capture(x){const local=x;return ()=>local;} const a=capture(ex.memory); capture(garden); a().grow(1);'],
    [true, 'function capture(x){return ()=>x;} function wrap(x){return capture(x);} const a=wrap(ex.memory); wrap(garden); a().grow(1);'],
    [true, 'function capture(x){return ()=>x;} let a; for(const x of [ex.memory,garden]) {const f=capture(x); a ||= f;} a().grow(1);'],
    [false, 'function capture(x){return ()=>x;} const a=capture(garden); capture(garden); a().grow();'],
  ]);
});

test('REG-WASM-ABSENT rest preserves the alternative where a property is missing', t => {
  growthCases(t, [
    [true, 'const o=flag?{x:garden}:{}; const {...rest}=o; const {x=ex.memory}=rest; x.grow(1);'],
    [true, 'const a=flag?[0,garden]:[0]; const [,...rest]=a; const [x=ex.memory]=rest; x.grow(1);'],
    [false, 'const o=flag?{x:garden}:{x:tree}; const {...rest}=o; const {x=ex.memory}=rest; x.grow();'],
  ]);
});

test('REG-WASM-RECURSIVE revisits a recursive function for newly reachable arguments', t => {
  growthCases(t, [
    [true, 'function f(p,n){if(n)f(ex.memory,0);else p.grow(1);} f(garden,1);'],
    [true, 'function f(p,q){if(flag)f(q,ex.memory);else p.grow(1);} f(garden,garden);'],
    [false, 'function f(p,n){if(n)f(garden,0);else p.grow();} f(garden,1);'],
  ]);
});

test('REG-WASM-DEAD literal conditions skip unreachable growth and writes', t => {
  growthCases(t, [
    [false, 'false && ex.memory.grow(1);'],
    [false, 'while(false) ex.memory.grow(1);'],
    [false, 'true || ex.memory.grow(1);'],
    [false, 'for(;0;) ex.memory.grow(1);'],
    ...[false, true].map(condition => [condition, `if(${condition}) ex.memory.grow(1);`]),
    [false, 'true ? garden.grow() : ex.memory.grow(1);'],
    [true, 'do { ex.memory.grow(1); } while(false);'],
    [true, 'false || ex.memory.grow(1);'],
    [true, 'let m=ex.memory; while(false)m=garden; m.grow(1);'],
  ]);
});

test('REG-WASM-OBJECT-SPREAD preserves a prior slot only when an alternative omits the key', t => {
  growthCases(t, [
    [true, 'const o={x:ex.memory,...(flag?{x:garden}:{})}; o.x.grow(1);'],
    [true, 'const partial=flag?{}:{x:garden}; const o={x:ex.memory,...partial}; o.x.grow(1);'],
    [true, 'const partial={...(flag?{x:garden}:{})}; const o={x:ex.memory,...partial}; o.x.grow(1);'],
    [false, 'const o={x:ex.memory,...(flag?{x:garden}:{x:undefined})}; o.x?.grow();'],
    [false, 'const o={x:ex.memory,...{x:garden}}; o.x.grow();'],
    [true, 'const o={x:garden,...(flag?{x:ex.memory}:{})}; o.x.grow(1);'],
  ]);
});

test('REG-WASM-DERIVED applies base fields at default construction and explicit super calls', t => {
  growthCases(t, [
    [true, 'let m=garden; class Base{field=(m=ex.memory);} class Derived extends Base{} new Derived(); m.grow(1);'],
    [true, 'let m=garden; class Base{field=(m=ex.memory);} class D extends Base{constructor(){super(); m.grow(1);}} new D();'],
    [true, 'let m=garden; class Base{field=(m=ex.memory);} class D extends Base{field=m.grow(1);} new D();'],
    [true, 'let m=garden; class Base{constructor(p){m=p;}} class D extends Base{} new D(ex.memory); m.grow(1);'],
    [true, 'let m=garden; class Base{constructor(p){m=p;}} class D extends Base{constructor(){super(ex.memory);}} new D(); m.grow(1);'],
    [true, 'let m=garden; class Base{field=(m=ex.memory);} new Base(); m.grow(1);'],
    [false, 'let m=garden; class Base{field=(m=ex.memory);} class D extends Base{} m.grow();'],
    [false, 'let m=garden; class Base{field=(m=ex.memory);} class D extends Base{field=(m=garden);} new D(); m.grow();'],
    [false, 'let m=garden; class Base{field=(m=ex.memory);} class D extends Base{constructor(){return {};}} new D(); m.grow();'],
  ]);
});

test('REG-WASM-REST-REENTRY revisits all represented recursive rest slots and the unknown tail', t => {
  growthCases(t, [
    [true, 'function f(n,...p){if(n)f(0,garden,ex.memory);else p[1].grow(1);} f(1,garden,garden);'],
    [true, 'function f(n,...p){if(n)f(0,garden,ex.memory);else p[1].grow(1);} f(1);'],
    [true, 'function f(n,...p){if(n)f(0,...items,ex.memory);else p[2].grow(1);} f(1,garden,garden);'],
    [true, 'function f(n,p){if(n)f(0,ex.memory);else p.grow(1);} f(1,garden);'],
    [false, 'function f(n,...p){if(n)f(0,ex.memory,garden);else p[1].grow();} f(1,garden,garden);'],
    [false, 'function f(n,...p){if(n)f(0,garden,...p);else p[1].grow();} f(1,garden,garden);'],
  ]);
});

test('#10273: ambiguous writes and opaque spreads retain possible memory slots', t => {
  growthCases(t, [
    [true, 'const a={memory:ex.memory}, b={memory:garden}; const target=flag?a:b; target.memory=garden; a.memory.grow(1);'],
    [false, 'const a={memory:ex.memory}; const target=flag?a:a; target.memory=garden; a.memory.grow(1);'],
    [true, 'const copy={...instance.exports}; copy.memory.grow(1);'],
    [true, 'const {other,...rest}=ex; rest.wasmMemory.grow(1);'],
    [false, 'const copy={...instance.exports,memory:garden}; copy.memory.grow();'],
    [false, 'const {memory:m,...rest}=ex; rest.memory?.grow();'],
  ]);
});

// Use real Node child processes instead of relying on the test driver's own
// outer context to be set (this file is also runnable directly).
test('REG-NESTED-TEST: refusing to start a nested runner is not a passing test', t => {
  const dir = temp(t);
  for (const [name, code] of [['pass', "import {writeFileSync} from 'node:fs'; writeFileSync('seen','yes')"],
    ['fail', "throw new Error('intentional fixture failure')"]]) {
    fs.writeFileSync(path.join(dir, name + '.test.mjs'), code);
  }
  const module = new URL('../../tools/validation/run-registry.mjs', import.meta.url).href;
  const driver = `import { runRegistry } from ${JSON.stringify(module)};
    const tests = ['pass','fail'].map(name => ({path:name+'.test.mjs',runner:'node-test'}));
    const result = await runRegistry({repoRoot:process.cwd(), registries:[{tests}],
      batch:process.env.BATCH === 'yes', batchChunkFiles:2,jobs:1});
    console.log(JSON.stringify(result));`;
  for (const batch of ['no','yes']) {
    for (const nested of [true,false]) {
      const env = {...process.env, BATCH:batch};
      if (nested) env.NODE_TEST_CONTEXT = 'child-v8'; else delete env.NODE_TEST_CONTEXT;
      const proc = spawnSync(process.execPath, ['--input-type=module','-e',driver], {cwd:dir,env,encoding:'utf8'});
      assert.equal(proc.status, 0, proc.stderr);
      const result = JSON.parse(proc.stdout);
      assert.equal(result.failed, nested ? 2 : 1);
      assert.equal(result.passed, nested ? 0 : 1);
      if (nested) assert.ok(result.details.every(d => /NODE_TEST_CONTEXT/.test(d.reason)));
      assert.equal(fs.existsSync(path.join(dir,'seen')), !nested);
      fs.rmSync(path.join(dir,'seen'), {force:true});
    }
  }
});
