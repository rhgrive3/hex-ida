#!/usr/bin/env node
/* Pinpoint ranks over the public-app corpus, one line per question.
 *
 *   node scripts/eval-pinpoint-corpus.mjs --corpus <dir> [--set development|training2|training3d|holdout|holdout2|holdout3|holdout4|holdout3d|all] \
 *        [--only app,app] [--root <checkout to measure>] [--jobs 3] [--timeout 400] \
 *        [--out <json>] [--compare <earlier --out json>] [--blind-summary]
 *
 * The corpus is built by build-pinpoint-corpus.py. Each app runs through
 * eval-pinpoint-ground-truth.mjs. A question counts once, with the best rank
 * among its functions: "manual" for the typed question, "auto" for the
 * overview shown after opening the file. An app that fails counts as missed
 * and makes the exit code 1.
 *
 * Informational: this prints numbers and does not gate CI. The holdout set is
 * for a final check only. Never use its results for tuning.
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const SCRIPTS = path.dirname(fileURLToPath(import.meta.url));
const args = process.argv.slice(2);
const option = (name, fallback = null) => {
  const i = args.indexOf(name);
  return i >= 0 && i + 1 < args.length ? args[i + 1] : fallback;
};
const fail = message => { console.error(message); process.exit(2); };
const readJson = file => JSON.parse(fs.readFileSync(file, 'utf8'));

const corpus = option('--corpus');
const SETS = ['development', 'training2', 'training3d', 'holdout', 'holdout2', 'holdout3', 'holdout4', 'holdout3d'];
const set = option('--set', 'development');
const jobs = Number(option('--jobs', '3'));
const timeout = Number(option('--timeout', '400')) * 1000;
if (!corpus || ![...SETS, 'all'].includes(set) || !(jobs >= 1) || !(timeout > 0)) {
  fail('usage: eval-pinpoint-corpus.mjs --corpus <dir> [--set development|training2|training3d|holdout|holdout2|holdout3|holdout4|holdout3d|all] [--only app,app] [--root <checkout>] [--jobs 3] [--timeout 400] [--out <json>] [--compare <json>] [--blind-summary]');
}
// REG-MEMBER-CORPUS (tests/pinpoint-3d-generic.test.mjs): blind output
// must omit identifying rows in logs, failures and the saved report alike.
// T1-B7: until the fixture is parsed and selection is known, even a JSON
// exception may contain a private name, path or excerpt of a question.
let blind = true;
async function main() {
  const root = path.resolve(option('--root', path.join(SCRIPTS, '..')));
  const defaultFixture = set.endsWith('3d') ? 'pinpoint-3d-apps.json' : 'pinpoint-public-apps.json';
  const fixture = readJson(option('--fixture', path.join(SCRIPTS, '../tests/fixtures', defaultFixture)));
  const inSet = fixture.apps.filter(a => set === 'all' || a.set === set);
  const only = option('--only')?.split(',');
  const apps = only ? inSet.filter(a => only.includes(a.name)) : inSet;
  if (only?.some(name => !inSet.some(a => a.name === name))) fail('unknown selection');
  blind = args.includes('--blind-summary') || set.startsWith('holdout') || apps.some(a => a.set.startsWith('holdout'));
  if (!apps.length) fail('no apps selected');
  const before = option('--compare') ? readJson(option('--compare')) : null;

  const fileOf = app => path.join(corpus, app.set, app.name);
  for (const app of apps) {
    const file = fileOf(app);
    if (!fs.existsSync(file) || !fs.existsSync(`${file}.json`)) fail(blind ? 'missing or mismatched corpus input' : `${file} is missing: run build-pinpoint-corpus.py`);
    if (createHash('sha256').update(fs.readFileSync(file)).digest('hex') !== app.sha256) fail(blind ? 'missing or mismatched corpus input' : `${file} differs from the fixture`);
  }

  // Internal, to check the summary: read <app>.<suffix> from here instead of running.
  const saved = option('--results');
  const suffix = option('--results-suffix', 'res');
  const work = saved || fs.mkdtempSync(path.join(os.tmpdir(), 'pinpoint-corpus-'));

  async function run(app) {
    const out = path.join(work, `${app.name}.${suffix}`);
    if (!saved) {
      const child = spawn(process.execPath, [path.join(SCRIPTS, 'eval-pinpoint-ground-truth.mjs'), '--binary', fileOf(app),
        '--truth', `${fileOf(app)}.json`, '--root', root, '--overview', '--out', out], { stdio:['ignore', 'ignore', 'pipe'], timeout });
      let log = '';
      child.stderr.on('data', chunk => { log = (log + chunk).slice(-2000); });
      const [code, signal] = await new Promise((resolve, reject) => {
        child.on('error', reject);
        child.on('close', (...end) => resolve(end));
      });
      if (code !== 0) throw new Error(`${signal ? `stopped by ${signal}` : `exit ${code}`}\n${log.trim()}`);
    }
    const result = readJson(out);
    app.questions.forEach((q, i) => {
      const n = result.rows.filter(r => r.id.startsWith(`q${i}.`)).length;
      if (n !== q.functions.length) throw new Error(`q${i}: ${n} of ${q.functions.length} functions measured`);
    });
    return result;
  }

  const lower = (a, b) => b && (!a || b < a) ? b : a;
  const questions = [];
  const failed = [];
  const engines = new Set(); // more than one: the checkout changed during the run
  const queue = [...apps];
  await Promise.all(Array.from({ length:Math.min(jobs, apps.length) }, async () => {
    for (let app; (app = queue.shift());) {
      let result = null;
      try {
        result = await run(app);
        engines.add(result.engine);
      } catch (error) {
        failed.push(app.name);
        if (!blind) console.error(`FAILED ${app.set}/${app.name}: ${error.message}`);
      }
      const auto = new Map((result?.automatic?.rows || []).map(r => [r.id, r.rank]));
      app.questions.forEach((q, i) => {
        const row = { set:app.set, app:app.name, binary:app.sha256, question:`q${i}`, label:q.label, manual:null, automatic:null, best:null };
        const found = (result?.rows || []).filter(r => r.id.startsWith(`${row.question}.`));
        for (const r of found) {
          if (lower(row.manual, r.rank) !== row.manual) row.best = r.id.slice(row.question.length + 1);
          row.manual = lower(row.manual, r.rank);
          row.automatic = lower(row.automatic, auto.get(r.id));
        }
        questions.push(row);
      });
    }
  }));
  if (!saved) fs.rmSync(work, { recursive:true, force:true });
  const place = new Map(apps.map((a, i) => [a.name, i]));
  questions.sort((a, b) => place.get(a.app) - place.get(b.app) || Number(a.question.slice(1)) - Number(b.question.slice(1)));

  const total = (rows, kind) => {
    const ranks = rows.map(r => r[kind]);
    const within = k => ranks.filter(r => r && r <= k).length;
    return { questions:ranks.length, top1:within(1), top3:within(3), top10:within(10), top40:within(40),
      mrr:Number((ranks.reduce((sum, r) => sum + (r ? 1 / r : 0), 0) / ranks.length).toFixed(4)) };
  };
  const totals = rows => ({ manual:total(rows, 'manual'), automatic:total(rows, 'automatic') });
  const key = r => [r.set, r.app, r.question, r.label, r.binary].join('/');
  const old = new Map((before?.questions || []).map(r => [key(r), r]));
  const show = (r, kind) => (old.has(key(r)) ? `${old.get(key(r))[kind] ?? '-'}>` : '') + (r[kind] ?? '-');
  const line = (name, t) => console.log(`${name.padEnd(18)} ${t.questions} questions  top1 ${t.top1}  top3 ${t.top3}  top10 ${t.top10}  top40 ${t.top40}  MRR ${t.mrr.toFixed(3)}`);

  const engine = blind ? null : [...engines].sort().join('+') || null;
  if (!blind) console.log(`root ${root}  engine ${engine ?? '-'}  set ${set}  apps ${apps.length}/${inSet.length}${before ? `  compared with ${before.root} engine ${before.engine}` : ''}`);
  if (set.startsWith('holdout') || set === 'all') console.log('holdout: do not use these results for tuning');
  if (!blind) for (const r of questions) {
    console.log(`${`${r.app} ${r.question}`.padEnd(26)} manual ${show(r, 'manual').padEnd(7)} auto ${show(r, 'automatic').padEnd(7)} ${r.label}  ${r.best ?? ''}`);
  }
  const now = totals(questions);
  line('manual', now.manual);
  line('auto', now.automatic);
  if (before && !blind) {
    const both = questions.filter(r => old.has(key(r)));
    if (both.length !== questions.length || both.length !== old.size) {
      console.log(`only ${both.length} questions are in both results (now ${questions.length}, before ${old.size})`);
    }
    if (both.length) {
      const was = totals(both.map(r => old.get(key(r))));
      line('manual before', was.manual);
      line('auto before', was.automatic);
      for (const kind of ['manual', 'automatic']) {
        const change = r => (r[kind] ?? Infinity) - (old.get(key(r))[kind] ?? Infinity);
        console.log(`${kind}: ${both.filter(r => change(r) < 0).length} better, ${both.filter(r => change(r) > 0).length} worse`);
      }
    }
  }
  if (failed.length && blind) console.log(`failed apps, counted as missed: ${failed.length}`);
  else if (failed.length) console.log(`failed apps, counted as missed: ${failed.join(' ')}`);
  const out = option('--out');
  if (out) fs.writeFileSync(out, JSON.stringify({ schema:'hex-pinpoint-corpus-result/v1', set, apps:apps.length, totals:now, ...(blind ? { failedCount:failed.length } : { root, engine, failed, questions }) }, null, 1) + '\n');
  process.exitCode = failed.length ? 1 : 0;
}

try {
  await main();
} catch (error) {
  if (!blind) throw error;
  fail('blind corpus evaluation failed');
}
