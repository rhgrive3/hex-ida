import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

import {
  BASELINE_REL,
  OWNERS,
  buildBaseline,
  compareToBaseline,
  runClockGate,
  scanClockDecisions,
  scanSourceForClockReads,
} from '../../tools/validation/no-clock-decisions.mjs';

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');

function classify(src) {
  return scanSourceForClockReads(src).map((r) => ({ kind: r.kind, decision: r.decision, clockOk: r.clockOk, line: r.line }));
}

function only(src) {
  const reads = scanSourceForClockReads(src);
  assert.equal(reads.length, 1, `expected one clock read in: ${src}\n got ${JSON.stringify(reads)}`);
  return reads[0];
}

test('report: elapsed time only logged', () => {
  const reads = classify('function f(){ const t0 = performance.now(); work(); console.log("took", performance.now() - t0); }');
  assert.deepEqual(reads.map((r) => [r.kind, r.decision]), [['performance.now', false], ['performance.now', false]]);
});

test('report: value passed to a call or thrown', () => {
  assert.equal(only('function f(){ cache.set("k", { at: Date.now() }); }').decision, false);
  assert.equal(only('function f(t0){ throw new Error(`late ${Date.now() - t0}`); }').decision, false);
});

test('decision: read in if / while / for / switch condition', () => {
  assert.equal(only('function f(s){ if (Date.now() - s > 100) stop(); }').decision, true);
  assert.equal(only('async function f(d){ while (performance.now() < d) { await step(); } }').decision, true);
  assert.equal(only('function f(){ for (let t = Date.now(); t < 5; t++) {} }').decision, true);
  assert.equal(only('function f(){ switch (new Date().getDay()) { case 0: return 1; } }').decision, true);
});

test('decision: value flows through variables and arithmetic into a condition', () => {
  const r = only('function f(start){ const now = Date.now(); const elapsed = now - start; if (elapsed > 5) stop(); }');
  assert.equal(r.decision, true);
  assert.match(r.why, /condition via elapsed/);
  assert.equal(only('function f(s){ const late = Math.max(0, Date.now() - s); if (late) stop(); }').decision, true);
});

test('decision: ternary test, return, returned object property, implicit return', () => {
  assert.equal(only('function f(d){ const x = Date.now() > d ? "late" : "ok"; log(x); }').decision, true);
  assert.equal(only('function f(){ return Date.now(); }').decision, true);
  assert.equal(only('function f(){ return { at: Date.now() }; }').decision, true);
  assert.equal(only('function f(){ const r = { at: new Date().toISOString() }; return r; }').decision, true);
  assert.equal(only('function f(){ const s = {}; s.at = Date.now(); return s; }').decision, true);
  assert.equal(only('const clock = () => Date.now();').decision, true);
  assert.equal(only('function f(xs){ return xs.filter((x) => x.exp > Date.now()); }').decision, true);
});

test('a container that is only tested is not a decision; returning it is', () => {
  assert.equal(only('function f(){ const rec = { at: Date.now(), ok: true }; if (rec.ok) log(rec); }').decision, false);
  assert.equal(only('function f(){ const rec = { at: Date.now(), ok: true }; if (rec.ok) return rec; return null; }').decision, true);
});

test('unknown is decision: stores to this, outer variables, parameter members, destructuring, param defaults', () => {
  assert.equal(only('class A { m(){ this.t = Date.now(); } }').why, 'this-store');
  assert.match(only('let last = 0; function f(){ last = Date.now(); }').why, /^outer-store last/);
  assert.match(only('function f(state){ state.at = Date.now(); }').why, /^param-store state/);
  assert.equal(only('function f(){ let a; [a] = [Date.now()]; log(a); }').why, 'destructure');
  assert.equal(only('function f({ now = Date.now() } = {}){ log(now); }').why, 'param-default');
  for (const src of [
    'class A { m(){ this.t = Date.now(); } }',
    'let last = 0; function f(){ last = Date.now(); }',
    'function f(state){ state.at = Date.now(); }',
  ]) assert.equal(only(src).decision, true, src);
});

test('module-level reads follow names across the whole file', () => {
  const reads = scanSourceForClockReads('const START = Date.now();\nexport function up(){ log(START); }\n');
  assert.equal(reads.length, 1);
  assert.equal(reads[0].decision, false);
  const used = scanSourceForClockReads('const START = Date.now();\nexport function up(){ return START; }\n');
  assert.equal(used[0].decision, true);
});

test('timers: numeric literal and variable delays are decisions, setTimeout(..., 0) is a yield (report)', () => {
  const reads = classify('function f(){ setTimeout(() => ctrl.abort(), 15000); setTimeout(next, 0); setTimeout(next, delay); window.setInterval(poll, 1_000); setInterval(poll, intervalMs); }');
  assert.deepEqual(
    reads.map((r) => [r.kind, r.decision]),
    [
      ['setTimeout', true],
      ['setTimeout', false],
      ['setTimeout', true],
      ['setInterval', true],
      ['setInterval', true],
    ],
  );
});

test('block-comment opener inside string literal does not blind scanner, and performance?.now?.() is detected', () => {
  const src = [
    'const s = "/* not a block comment";',
    'const s2 = \'/* also not a block comment\';',
    'function f(d) {',
    '  if (performance?.now?.() > d) return 1;',
    '  setTimeout(() => {}, delayVar);',
    '  return 0;',
    '}',
  ].join('\n');
  const reads = classify(src);
  assert.deepEqual(
    reads.map((r) => [r.kind, r.decision]),
    [
      ['performance.now', true],
      ['setTimeout', true],
    ],
  );
});

test('no false reads in strings, comments, regex literals; new Date(arg) reads no clock', () => {
  const src = [
    'const a = "Date.now()";',
    "const b = 'performance.now()';",
    '// if (Date.now() > x) return;',
    '/* new Date() */',
    'const re = /Date.now()/g;',
    'const tpl = `Date.now() ${x}`;',
    'function f(ts){ return new Date(ts); }',
    'const fnRef = Date.now;',
  ].join('\n');
  assert.deepEqual(scanSourceForClockReads(src), []);
});

test('reads inside template substitutions are found', () => {
  const r = only('function f(){ return `at ${Date.now()}`; }');
  assert.equal(r.decision, true);
});

test('clock-ok on the same or previous line excludes and counts the read; empty reason is ignored', () => {
  const prev = only('function f(){\n  // clock-ok: animation pacing\n  const t = performance.now();\n  if (t) x();\n}');
  assert.equal(prev.clockOk, true);
  assert.equal(prev.line, 3);
  const same = only('function f(){ if (Date.now() > d) x(); } // clock-ok: debounce of user input');
  assert.equal(same.clockOk, true);
  const empty = only('function f(){ if (Date.now() > d) x(); } // clock-ok:   ');
  assert.equal(empty.clockOk, false);
  const far = only('// clock-ok: too far away\n\nfunction f(){ if (Date.now() > d) x(); }');
  assert.equal(far.clockOk, false);
});

test('statements without semicolons are split at line breaks', () => {
  const r = only('function f(){\n  const t = Date.now()\n  log(t)\n  return 1\n}');
  assert.equal(r.decision, false);
});

function makeRepo(files) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'g-clock-'));
  for (const [rel, content] of Object.entries(files)) {
    const abs = path.join(root, rel);
    fs.mkdirSync(path.dirname(abs), { recursive: true });
    fs.writeFileSync(abs, content);
  }
  return root;
}

test('repo scan: owners, vendor/generated exclusions, clock-ok counts', () => {
  const root = makeRepo({
    'js/decompiler/a.js': 'export function f(s){ if (Date.now() > s) return 1; return 0; }\n',
    'js/ai/b.js': 'export function g(){ console.log(Date.now()); }\n// clock-ok: ui debounce\nsetTimeout(h, 250);\n',
    'js/vendor/lib.js': 'export const x = () => Date.now();\n',
    'js/core/hex-engine-wasm.js': 'export const y = () => Date.now();\n',
    'js/thing.generated.js': 'export const z = () => Date.now();\n',
  });
  try {
    const scan = scanClockDecisions({ repoRoot: root });
    assert.deepEqual(Object.keys(scan.files).sort(), ['js/ai/b.js', 'js/decompiler/a.js']);
    assert.equal(scan.owners.wo1.decision, 1);
    assert.equal(scan.owners.wo4.decision, 0);
    assert.equal(scan.owners.wo4.report, 1);
    assert.equal(scan.owners.wo4.clockOk, 1);
    const base = buildBaseline(scan);
    assert.deepEqual(Object.keys(base.owners), OWNERS);
    assert.deepEqual(base.totals, { decision: 1, report: 1, clockOk: 1 });
    assert.deepEqual(base.owners.wo1.files, { 'js/decompiler/a.js': 1 });
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('ratchet: increase fails, decrease passes, --update only lowers unless --allow-increase', () => {
  const root = makeRepo({
    'js/decompiler/a.js': 'export function f(s){ if (Date.now() > s) return 1; return 0; }\n',
  });
  const baselinePath = path.join(root, BASELINE_REL);
  const readBase = () => JSON.parse(fs.readFileSync(baselinePath, 'utf8'));
  try {
    assert.equal(runClockGate({ repoRoot: root }).ok, false, 'missing baseline fails');
    assert.equal(runClockGate({ repoRoot: root, update: true }).updated, true, 'first --update creates it');
    assert.equal(readBase().owners.wo1.decision, 1);
    assert.equal(runClockGate({ repoRoot: root }).ok, true);

    fs.writeFileSync(path.join(root, 'js/decompiler/b.js'), 'export const g = () => performance.now();\n');
    const grown = runClockGate({ repoRoot: root });
    assert.equal(grown.ok, false);
    assert.match(grown.failures.join('\n'), /WO1: clock decisions increased 1 -> 2/);
    assert.match(grown.failures.join('\n'), /js\/decompiler\/b\.js 0->1/);

    const refused = runClockGate({ repoRoot: root, update: true });
    assert.equal(refused.ok, false);
    assert.equal(refused.updated, false);
    assert.equal(readBase().owners.wo1.decision, 1, 'baseline not raised without --allow-increase');

    const raised = runClockGate({ repoRoot: root, update: true, allowIncrease: true });
    assert.equal(raised.updated, true);
    assert.equal(readBase().owners.wo1.decision, 2);

    fs.rmSync(path.join(root, 'js/decompiler/a.js'));
    fs.rmSync(path.join(root, 'js/decompiler/b.js'));
    fs.writeFileSync(path.join(root, 'js/decompiler/clean.js'), 'export const f = () => 0;');
    assert.equal(runClockGate({ repoRoot: root }).ok, true, 'decrease passes');
    assert.equal(runClockGate({ repoRoot: root, update: true }).updated, true, 'lowering needs no flag');
    assert.equal(readBase().owners.wo1.decision, 0);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('compareToBaseline is per owner: one owner going up fails even if another goes down', () => {
  const scan = {
    owners: {
      wo1: { decision: 3, report: 0, clockOk: 0, files: { 'js/decompiler/a.js': 3 } },
      wo2: { decision: 0, report: 0, clockOk: 0, files: {} },
    },
    files: {},
  };
  const baseline = { owners: { wo1: { decision: 2, files: { 'js/decompiler/a.js': 2 } }, wo2: { decision: 5, files: {} } } };
  const res = compareToBaseline(scan, baseline);
  assert.equal(res.ok, false);
  assert.equal(res.failures.length, 1);
  assert.match(res.failures[0], /^WO1: clock decisions increased 2 -> 3/);
});

test('committed baseline has every owner with numeric counts', () => {
  const base = JSON.parse(fs.readFileSync(path.join(REPO_ROOT, BASELINE_REL), 'utf8'));
  assert.equal(base.schemaVersion, 1);
  assert.equal(base.gate, 'G-CLOCK');
  for (const owner of OWNERS) {
    assert.ok(Number.isSafeInteger(base.owners[owner]?.decision), `${owner} decision count`);
    assert.ok(Number.isSafeInteger(base.owners[owner]?.clockOk), `${owner} clock-ok count`);
  }
});

test('TEST-R8-001 scalar conversions and computed time accessors propagate decisions', () => {
  for (const read of ['new globalThis.Date()', "Date['now']()", 'performance["now"]()']) {
    assert.equal(only(`function f(){ const t=${read}; const b=Boolean(t); if(b) go(); }`).decision,true);
  }
  assert.equal(only('function f(){ let a=1,b=Date.now(); log(a,b); }').decision,false);
  assert.equal(only('function f(){ let a=1; a=2,b=Date.now(); }').decision,true);
});

test('REG-CLOCK-COUNT malformed counts cannot authorize extra clock decisions', t => {
  const repoRoot = makeRepo({ 'js/app.js': 'export const read = () => Date.now();' });
  t.after(() => fs.rmSync(repoRoot, { recursive: true, force: true }));
  const scan = scanClockDecisions({ repoRoot });
  const baseline = buildBaseline(scan);
  assert.equal(compareToBaseline(scan, baseline).ok, true);
  for (const count of ['invalid', '1', 1.5]) {
    baseline.owners.wo5.decision = count;
    assert.equal(compareToBaseline(scan, baseline).ok, false);
  }
});

test('REG-CLOCK-INPUT a missing js directory cannot replace the baseline with zeroes', t => {
  const repoRoot = makeRepo({ 'js/app.js': 'export const read = () => Date.now();' });
  t.after(() => fs.rmSync(repoRoot, { recursive: true, force: true }));
  runClockGate({ repoRoot, update: true });
  const file = path.join(repoRoot, BASELINE_REL);
  const original = fs.readFileSync(file, 'utf8');
  fs.renameSync(path.join(repoRoot, 'js'), path.join(repoRoot, 'moved'));
  assert.throws(() => runClockGate({ repoRoot, update: true }), /js/);
  assert.equal(fs.readFileSync(file, 'utf8'), original);
});

test('REG-CLOCK-EMPTY refuses to erase the baseline when no eligible JS remains', t => {
  const repoRoot = makeRepo({ 'js/app.js': 'export const read = () => Date.now();' });
  t.after(() => fs.rmSync(repoRoot, { recursive: true, force: true }));
  assert.equal(runClockGate({ repoRoot, update: true }).ok, true);
  const file = path.join(repoRoot, BASELINE_REL);
  const original = fs.readFileSync(file);
  fs.unlinkSync(path.join(repoRoot, 'js/app.js'));
  for (const update of [false, true]) {
    assert.throws(() => runClockGate({ repoRoot, update }), /no .*files/i);
    assert.deepEqual(fs.readFileSync(file), original);
  }
  fs.writeFileSync(path.join(repoRoot, 'js/empty.generated.js'), '');
  assert.throws(() => runClockGate({ repoRoot, update: true, allowIncrease: true }), /no .*files/i);
  assert.deepEqual(fs.readFileSync(file), original);
  fs.writeFileSync(path.join(repoRoot, 'js/app.js'), 'export const read = () => 1;');
  assert.equal(runClockGate({ repoRoot, update: true }).updated, true);
  assert.equal(JSON.parse(fs.readFileSync(file, 'utf8')).totals.decision, 0);
});
