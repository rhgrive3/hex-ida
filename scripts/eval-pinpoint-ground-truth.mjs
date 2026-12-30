#!/usr/bin/env node
/* Rank and recall of Pinpoint against a table of verified code sites.
 *
 *   node scripts/eval-pinpoint-ground-truth.mjs --binary <file> [--truth <json>] \
 *        [--root <checkout to measure>] [--out <json>] [--limit 40] [--overview]
 *
 * The binary is opened in the real browser application, so the measured path is
 * the one a user runs. Each table entry is an instruction site: the enclosing
 * function comes from the application's own function table. Nothing about any
 * binary is built in. Use --root to measure another checkout (baseline) with
 * the same script; its WASM must have been built from its own source.
 *
 * Informational: this prints numbers and does not gate CI.
 */
import fs from 'node:fs';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { fileURLToPath, pathToFileURL } from 'node:url';

const HERE = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const args = process.argv.slice(2);
const option = (name, fallback = null) => {
  const i = args.indexOf(name);
  return i >= 0 && i + 1 < args.length ? args[i + 1] : fallback;
};

/** Runs inside the page. */
async function measure({ targets, limit, overview }) {
  const app = /** @type {any} */ (window).__app;
  const load = (/** @type {string} */ url) => import(url);
  const { compileGoal } = await load('/js/goalc.js');
  const { investigationServiceFor } = await load('/js/analysis/investigation-service.js');
  const service = investigationServiceFor(app);
  const pause = ms => new Promise(resolve => setTimeout(resolve, ms));
  const hex = a => a == null ? null : '0x' + BigInt(a).toString(16);
  // Names, shapes and symbols are published one after another. Wait until
  // they stop changing: a query on a moving snapshot is rejected as stale.
  await service.ensureMetadata({}).catch(() => {});
  await app.ensureShapes?.(() => {});
  await service.buildProgram({});
  for (let i = 0, quiet = 0, last = ''; i < 120 && quiet < 4; i++) {
    const now = [app.symbols?.gen, !!app.program, !!app.shapes, !!app.fields].join();
    quiet = now === last ? quiet + 1 : 0;
    last = now;
    await pause(500);
  }
  const attempt = async fn => {
    for (let i = 0; ; i++) {
      try { return await fn(); } catch (error) {
        if (i === 2) throw error;
        await pause(1500);
      }
    }
  };
  const position = (list, addr) => {
    const i = (list || []).findIndex(c => c.addr != null && BigInt(c.addr) === addr);
    return i < 0 ? null : i + 1;
  };
  // The overview runs first, as it does for a user who just opened the file.
  const overviewStarted = performance.now();
  const report = overview ? (await attempt(() => service.overview({}))).report : null;
  const overviewMs = Math.round(performance.now() - overviewStarted);
  const rows = [];
  for (const target of targets) {
    const fn = app.symbols.functionStartAt(BigInt(target.vmAddress));
    const started = performance.now();
    const goal = compileGoal(target.label).goal;
    const r = await attempt(() => service.investigate(goal, { limit }));
    rows.push({
      id:target.id, label:target.label, site:target.vmAddress, function:hex(fn), goal:goal.id,
      rank:position(r.ranked.candidates, fn), total:r.ranked.total,
      reasons:(r.ranked.candidates.find(c => c.addr === fn)?.reasons || []).map(x => `${x.code}:${Math.round(x.points)}`),
      pin:{ kind:r.pin?.kind ?? null, verdict:r.pin?.verdict ?? null, rank:position(r.pin?.candidates, fn) },
      ms:Math.round(performance.now() - started),
    });
  }
  let automatic = null;
  if (report) {
    const best = new Map();
    for (const row of rows) {
      // Only the list of the goal that was asked for counts, not a lucky place under
      // another one. A question that the overview has no goal for may be anywhere.
      const own = report.goals.filter(g => g.goal.id === row.goal);
      for (const g of own.length ? own : report.goals) {
        const rank = position(g.candidates, BigInt(row.function));
        if (rank && (!best.has(row.id) || rank < best.get(row.id).rank)) best.set(row.id, { goal:g.goal.id, rank });
      }
    }
    automatic = { ms:overviewMs, rows:rows.map(row => ({ id:row.id, ...(best.get(row.id) || { goal:null, rank:null }) })),
      pinned:report.pinned.map(p => ({ goal:p.goal?.id ?? null, kind:p.kind, verdict:p.verdict, top:hex(p.top?.addr) })) };
  }
  return { rows, automatic };
}

const binary = option('--binary');
if (!binary) {
  console.error('usage: eval-pinpoint-ground-truth.mjs --binary <file> [--truth <json>] [--root <checkout>] [--out <json>] [--limit 40] [--overview]');
  process.exit(2);
}
const root = path.resolve(option('--root', HERE));
const truth = JSON.parse(fs.readFileSync(option('--truth', path.join(HERE, 'tests/fixtures/bainary-test-ground-truth.json')), 'utf8'));
const limit = Number(option('--limit', '40'));
const engine = createHash('sha256').update(fs.readFileSync(path.join(root, 'js/core/hex-engine-wasm.js'))).digest('hex').slice(0, 12);

const harness = file => import(pathToFileURL(path.join(HERE, 'tests/perf', file)).href);
const { resolveChromiumExecutable, startStaticServer } = await harness('bainary-ux-probe.mjs');
const { openBinaryInPage } = await harness('bainary-ux-probe/scenarios-io.mjs');
const { chromium } = await import('playwright');
const server = await startStaticServer(root);
const browser = await chromium.launch({ headless:true, executablePath:resolveChromiumExecutable(),
  args:['--no-sandbox', '--disable-dev-shm-usage', '--js-flags=--max-old-space-size=8192'] });
let result;
try {
  const page = await (await browser.newContext({ locale:'ja-JP' })).newPage();
  await openBinaryInPage(page, `http://127.0.0.1:${server.address().port}/index.html`, path.resolve(binary), 600000);
  page.setDefaultTimeout(0);
  result = await page.evaluate(measure, { targets:truth.targets, limit, overview:args.includes('--overview') });
} finally {
  await browser.close();
  server.close();
}

const { rows, automatic } = result;
const within = k => rows.filter(r => r.rank != null && r.rank <= k).length;
console.log(`root ${root}  engine ${engine}  limit ${limit}`);
for (const r of rows) {
  const a = automatic?.rows.find(x => x.id === r.id);
  console.log(`${r.id.padEnd(18)} ${r.function}  rank ${r.rank ?? '-'}/${r.total}  pin ${r.pin.kind}:${r.pin.verdict} #${r.pin.rank ?? '-'}` +
    `${a ? `  auto ${a.goal ?? '-'} #${a.rank ?? '-'}` : ''}  ${r.reasons.join(' ')}  ${r.ms}ms`);
}
console.log(`recall@${limit} ${within(limit)}/${rows.length}  top1 ${within(1)}  top5 ${within(5)}  top10 ${within(10)}  ` +
  `MRR ${(rows.reduce((sum, r) => sum + (r.rank ? 1 / r.rank : 0), 0) / rows.length).toFixed(3)}`);
if (automatic) console.log(`overview ${automatic.ms}ms  pinned ${automatic.pinned.map(p => `${p.goal}:${p.kind}:${p.top ?? '-'}`).join(' ')}`);
const out = option('--out');
if (out) fs.writeFileSync(out, JSON.stringify({ root, engine, limit, ...result }, null, 2) + '\n');
