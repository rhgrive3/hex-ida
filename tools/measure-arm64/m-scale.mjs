// Large-binary scale: setup time, function count, decompile latency on N seeded-random functions, peak RSS.
// Usage: node --max-old-space-size=6144 m-scale.mjs <bin> <N> <out.json> [perFunctionTimeoutMs]
import fs from 'node:fs';
import { openProduct } from '../validation/public-benchmark/product-host.mjs';

const [bin, nArg, outPath, toArg] = process.argv.slice(2);
const N = Number(nArg || 200), perFnTimeout = Number(toArg || 30000);
let peak = 0; const tick = setInterval(() => { peak = Math.max(peak, process.memoryUsage().rss); }, 200);
const t0 = performance.now(); let p, state = 'PASS', reason = null;
const r = { binary: bin, bytes: fs.statSync(bin).size };

function sortedCountEntries(map, keyName, limit = 0) {
  const arr = Array.from(map.entries())
    .sort((a, b) => (b[1] - a[1]) || (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0))
    .map(([k, count]) => ({ [keyName]: k, count }));
  return limit > 0 ? arr.slice(0, limit) : arr;
}

try {
  p = await openProduct(bin);
  if (p.unsupported) throw new Error(p.reason);
  const s = await p.query.snapshot(); const fns = [];
  for (let offset = 0; ;) { const pg = await p.query.functions(s, {}, { offset, limit: 1000 }); fns.push(...(pg.value ?? [])); if (pg.page?.next == null) break; offset = pg.page.next; }
  r.setupMs = Math.round(performance.now() - t0); r.functions = fns.length; r.profile = p.profile;
  let seed = 12345; const rnd = () => (seed = (seed * 1103515245 + 12345) % 2147483648) / 2147483648;
  const pick = fns.map((f) => [rnd(), f]).sort((a, b) => a[0] - b[0]).slice(0, N).map((x) => x[1]);
  const lat = []; const comp = {}; let timeouts = 0, crashes = 0;
  const reasonMap = new Map();
  const comboMap = new Map();
  const markerCounts = {
    argumentsUnknownText: 0,
    argumentsUnknownFlagOnly: 0,
    unresolvedIndirectBranch: 0,
    unsupportedInsnFns: 0,
    jsAsmFallback: 0,
  };
  const unsupWordMap = new Map(); // word -> { count, fnCount }
  const partialSamples = {};

  for (const f of pick) {
    const t = performance.now();
    try {
      const res = await Promise.race([p.query.decompile(await p.query.snapshot(), f.address), new Promise((_, rej) => setTimeout(() => rej(new Error('fn-timeout')), perFnTimeout))]);
      const c = res?.status?.completeness ?? res?.completeness ?? 'unknown'; comp[c] = (comp[c] || 0) + 1;
      if (c !== 'complete') {
        const statusReason = res?.status?.reason ?? 'none';
        const rawLoss = res?.status?.lossReasons ?? res?.value?.lossReasons ?? [];
        const lossReasons = Array.isArray(rawLoss) ? rawLoss.filter((x) => typeof x === 'string' && x.length > 0) : [];
        const effectiveReasons = lossReasons.length > 0 ? lossReasons : [`no-lossReasons:${statusReason}`];
        for (const lr of effectiveReasons) {
          reasonMap.set(lr, (reasonMap.get(lr) || 0) + 1);
        }
        const combo = effectiveReasons.slice().sort().join('+');
        comboMap.set(combo, (comboMap.get(combo) || 0) + 1);

        const text = res?.value?.pseudocode ?? res?.value?.text ?? '';
        const hasArgsUnknownText = text.includes('/* arguments unknown */');
        if (hasArgsUnknownText) markerCounts.argumentsUnknownText += 1;
        else if (lossReasons.includes('unknown-call-arguments')) markerCounts.argumentsUnknownFlagOnly += 1;
        if (text.includes('/* unresolved indirect branch')) markerCounts.unresolvedIndirectBranch += 1;
        if (text.includes('__asm(')) markerCounts.jsAsmFallback += 1;

        const fnWords = new Set();
        for (const m of text.matchAll(/arm64 insn 0x([0-9a-fA-F]+)/g)) {
          const w = '0x' + m[1].toLowerCase().padStart(8, '0');
          const cur = unsupWordMap.get(w) || { count: 0, fnCount: 0 };
          cur.count += 1;
          if (!fnWords.has(w)) {
            cur.fnCount += 1;
            fnWords.add(w);
          }
          unsupWordMap.set(w, cur);
        }
        if (fnWords.size > 0) markerCounts.unsupportedInsnFns += 1;

        if (!partialSamples[combo]) partialSamples[combo] = [];
        if (partialSamples[combo].length < 3) {
          const markers = [...text.matchAll(/\/\*[^*\n]*(?:arm64 insn|arguments unknown|unresolved|unsupported|unhandled)[^*\n]*\*\/|__asm\([^)]*\)/g)]
            .map((m) => m[0])
            .slice(0, 6);
          partialSamples[combo].push({
            addr: typeof f.address === 'bigint' ? '0x' + f.address.toString(16) : String(f.address),
            name: f.name ?? null,
            reason: statusReason,
            lossReasons,
            markers,
          });
        }
      }
    } catch (e) { if (String(e.message) === 'fn-timeout') timeouts++; else crashes++; }
    lat.push(performance.now() - t);
  }
  lat.sort((a, b) => a - b); const q = (x) => Math.round(lat[Math.min(lat.length - 1, Math.floor(x * lat.length))] || 0);
  const unsupportedInsns = Array.from(unsupWordMap.entries())
    .sort((a, b) => (b[1].count - a[1].count) || (b[1].fnCount - a[1].fnCount) || (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0))
    .slice(0, 30)
    .map(([word, stat]) => ({ word, count: stat.count, fnCount: stat.fnCount }));
  Object.assign(r, {
    sampled: pick.length,
    decompileP50Ms: q(0.5),
    decompileP95Ms: q(0.95),
    decompileMaxMs: Math.round(lat.at(-1) || 0),
    completeness: comp,
    timeouts,
    crashes,
    partialByReason: sortedCountEntries(reasonMap, 'reason'),
    partialByCombo: sortedCountEntries(comboMap, 'combo'),
    partialMarkerCounts: markerCounts,
    unsupportedInsns,
    partialSamples,
  });
} catch (e) { state = 'ERROR'; reason = String(e?.stack || e).slice(0, 2000); }
clearInterval(tick); r.state = state; r.reason = reason; r.totalMs = Math.round(performance.now() - t0); r.peakRssMiB = Math.round(peak / 1048576);
try { await p?.close?.(); } catch {}
fs.writeFileSync(outPath, JSON.stringify(r, (k, v) => typeof v === 'bigint' ? '0x' + v.toString(16) : v, 1));
console.log(JSON.stringify({ ...r, profile: undefined, partialSamples: undefined }));
process.exit(0);
