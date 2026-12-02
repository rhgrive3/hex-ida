/*
 * Parallel shard worker for Pinpoint full-corpus accuracy features (§3.6).
 * Spawned by tests/accuracy-base.mjs via child_process.fork (up to 10-way parallel).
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

process.on('message', async (msg) => {
  try {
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

    process.send({ ok: true, hit, decided, miss, byKind });
    process.exit(0);
  } catch (err) {
    process.send({ ok: false, error: String(err?.stack || err) });
    process.exit(1);
  }
});
