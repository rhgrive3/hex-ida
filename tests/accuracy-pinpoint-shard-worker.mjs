/*
 * Parallel shard worker for Pinpoint accuracy features (§3.6).
 * Spawned by tests/accuracy-base.mjs via child_process.fork.
 *
 * Two protocols share this file:
 *  - one-shot (pinpoint-full, pinpoint-partial-full): one message carrying a
 *    shard, one aggregate reply, then exit.
 *  - records (the seven pinpoint partition features): many messages on one
 *    long-lived process. The binary is opened once per process and every case
 *    returns a slim record. The scorer stays in accuracy-base.mjs.
 */
import { openBinary } from './harness.mjs';
import { pinpointField } from '../js/pinpoint.js';
import { parseGoal } from '../js/goals.js';

function makeCachedAnalyze(rawAnalyze) {
  if (typeof rawAnalyze !== 'function') return rawAnalyze;
  const cache = new Map();
  const MAX_CACHE = 4096;
  return async (addr, ...rest) => {
    const key = `${typeof addr === 'bigint' ? addr.toString() : String(addr)}:${rest[0] ?? ''}`;
    if (cache.has(key)) return cache.get(key);
    const res = await rawAnalyze(addr, ...rest);
    if (cache.size >= MAX_CACHE) cache.clear();
    cache.set(key, res);
    return res;
  };
}

/*
 * Keeps exactly the fields the scorers read (top.className, top.field.name,
 * verdict) so the reply survives IPC JSON. A missing top stays missing.
 * undefined is dropped by JSON, and reads of an absent key give undefined,
 * which is how the scorers already treated it.
 */
export function slimPinpointResult(res) {
  if (!res) return {};
  const top = res.top;
  return {
    verdict: res.verdict,
    top: top ? { className: top.className, field: top.field ? { name: top.field.name } : top.field } : top,
  };
}

let recordWorld = null;
let recordAnalyze = null;

async function runRecords(job) {
  if (!recordWorld) recordWorld = await openBinary(job.targetPath);
  if (!recordAnalyze) recordAnalyze = makeCachedAnalyze(recordWorld.analyze);
  const w = recordWorld;
  const out = [];
  for (const query of job.queries) {
    const goal = parseGoal(query);
    if (!goal && job.skipNullGoal) { out.push({ dropped: true }); continue; }
    const res = await pinpointField({
      goal,
      fields: w.fields,
      program: w.program,
      symbols: w.symbols,
      ...(job.includeStrings === false ? {} : { strings: w.strings }),
      analyze: recordAnalyze,
      ...(job.includeScanAccess ? { scanAccess: w.scanAccess } : {}),
      ...(job.extraOpts || {}),
    });
    out.push(slimPinpointResult(res));
  }
  return out;
}

async function runOneShot(msg) {
  const { targetPath, cases, includeScanAccess = false, includeStrings = true } = msg;
  const w = await openBinary(targetPath);
  const analyze = makeCachedAnalyze(w.analyze);
  let hit = 0;
  let decided = 0;
  const miss = [];
  const byKind = {};

  for (let i = 0; i < cases.length; i++) {
    const tc = cases[i];
    const kind = tc.kind || 'default';
    if (!byKind[kind]) byKind[kind] = { hit: 0, total: 0 };
    byKind[kind].total++;

    const goal = parseGoal(tc.query);
    if (!goal) continue;
    const res = await pinpointField({
      goal,
      fields: w.fields,
      program: w.program,
      symbols: w.symbols,
      ...(includeStrings ? { strings: w.strings } : {}),
      analyze,
      ...(includeScanAccess ? { scanAccess: w.scanAccess } : {}),
    });
    const top = res && res.top;
    if (!top) {
      if (miss.length < 3) miss.push(`${tc.kind ? `[${tc.kind}] ` : ''}${tc.query} → 決まらず`);
      continue;
    }
    decided++;
    if (top.className === tc.cls && (top.field && top.field.name) === tc.ivName) {
      hit++;
      byKind[kind].hit++;
    } else if (miss.length < 3) {
      miss.push(`${tc.kind ? `[${tc.kind}] ` : ''}${tc.query} → ${top.className}.${top.field && top.field.name}`);
    }
  }

  return { hit, decided, miss, byKind };
}

process.on('message', async (msg) => {
  if (msg && msg.mode === 'records') {
    try {
      const records = await runRecords(msg);
      process.send({ ok: true, records });
    } catch (err) {
      process.send({ ok: false, error: String(err?.stack || err) });
    }
    return;
  }
  try {
    const agg = await runOneShot(msg);
    process.send({ ok: true, ...agg });
    process.exit(0);
  } catch (err) {
    process.send({ ok: false, error: String(err?.stack || err) });
    process.exit(1);
  }
});
