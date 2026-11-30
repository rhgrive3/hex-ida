// Large-binary scale: setup time, function count, decompile latency on N seeded-random functions, peak RSS.
// Usage: node --max-old-space-size=6144 m-scale.mjs <bin> <N> <out.json> [perFunctionTimeoutMs]
import fs from 'node:fs';
import { openProduct } from '../validation/public-benchmark/product-host.mjs';
const [bin, nArg, outPath, toArg] = process.argv.slice(2);
const N = Number(nArg || 200), perFnTimeout = Number(toArg || 30000);
let peak = 0; const tick = setInterval(() => { peak = Math.max(peak, process.memoryUsage().rss); }, 200);
const t0 = performance.now(); let p, state = 'PASS', reason = null;
const r = { binary: bin, bytes: fs.statSync(bin).size };
try {
  p = await openProduct(bin);
  if (p.unsupported) throw new Error(p.reason);
  const s = await p.query.snapshot(); const fns = [];
  for (let offset = 0; ;) { const pg = await p.query.functions(s, {}, { offset, limit: 1000 }); fns.push(...(pg.value ?? [])); if (pg.page?.next == null) break; offset = pg.page.next; }
  r.setupMs = Math.round(performance.now() - t0); r.functions = fns.length; r.profile = p.profile;
  let seed = 12345; const rnd = () => (seed = (seed * 1103515245 + 12345) % 2147483648) / 2147483648;
  const pick = fns.map((f) => [rnd(), f]).sort((a, b) => a[0] - b[0]).slice(0, N).map((x) => x[1]);
  const lat = []; const comp = {}; let timeouts = 0, crashes = 0;
  for (const f of pick) {
    const t = performance.now();
    try {
      const res = await Promise.race([p.query.decompile(await p.query.snapshot(), f.address), new Promise((_, rej) => setTimeout(() => rej(new Error('fn-timeout')), perFnTimeout))]);
      const c = res?.status?.completeness ?? res?.completeness ?? 'unknown'; comp[c] = (comp[c] || 0) + 1;
    } catch (e) { if (String(e.message) === 'fn-timeout') timeouts++; else crashes++; }
    lat.push(performance.now() - t);
  }
  lat.sort((a, b) => a - b); const q = (x) => Math.round(lat[Math.min(lat.length - 1, Math.floor(x * lat.length))] || 0);
  Object.assign(r, { sampled: pick.length, decompileP50Ms: q(0.5), decompileP95Ms: q(0.95), decompileMaxMs: Math.round(lat.at(-1) || 0), completeness: comp, timeouts, crashes });
} catch (e) { state = 'ERROR'; reason = String(e?.stack || e).slice(0, 2000); }
clearInterval(tick); r.state = state; r.reason = reason; r.totalMs = Math.round(performance.now() - t0); r.peakRssMiB = Math.round(peak / 1048576);
try { await p?.close?.(); } catch {}
fs.writeFileSync(outPath, JSON.stringify(r, (k, v) => typeof v === 'bigint' ? '0x' + v.toString(16) : v, 1));
console.log(JSON.stringify({ ...r, profile: undefined }));
process.exit(0);
