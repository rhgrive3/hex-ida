// Function boundaries, names (signature/metadata recovery) and call-graph accuracy
// against ground truth from the unstripped twin. Usage: node m-names.mjs <bin> <truth.json> <out.json>
import fs from 'node:fs';
import { openProduct } from '../validation/public-benchmark/product-host.mjs';
const [bin, truthPath, outPath] = process.argv.slice(2);
const truth = JSON.parse(fs.readFileSync(truthPath, 'utf8'));
const norm = (n) => String(n ?? '').replace(/@.*$/, '').replace(/^_(?=[A-Za-z_$-])/, '').replace(/\.(isra|constprop|part|cold|lto_priv)\.\d+.*$/, '');
const generic = (n) => !n || /^(sub|fn|func|loc|nullsub|j|unk)_[0-9a-f]+$/i.test(n) || /^\$[xd]/.test(n) || /^0x[0-9a-f]+$/i.test(n);
const t0 = performance.now();
const p = await openProduct(bin);
const s = await p.query.snapshot();
const fns = [];
for (let offset = 0; ;) { const pg = await p.query.functions(s, {}, { offset, limit: 1000 }); fns.push(...(pg.value ?? [])); if (pg.page?.next == null) break; offset = pg.page.next; }
const openMs = performance.now() - t0;
const hex = new Map(fns.map((f) => [BigInt(f.address), f]));
const tmap = new Map(truth.functions.map((f) => [BigInt(f.addr), f.names.map(norm)]));
let bHit = 0, nHit = 0, nNamed = 0, nWrong = 0; const misses = [];
const miss = (a, want, got) => { if (misses.length < 40) misses.push({ addr: '0x' + a.toString(16), want, got }); };
for (const [a, names] of tmap) {
  const f = hex.get(a); if (!f) { miss(a, names[0], null); continue; }
  bHit++;
  const got = norm(f.name);
  if (generic(f.name)) { miss(a, names[0], f.name); continue; }
  nNamed++;
  if (names.includes(got) || names.some((n) => got && (n.includes(got) || got.includes(n)) && Math.min(n.length, got.length) >= 6)) nHit++;
  else { nWrong++; miss(a, names[0], f.name); }
}
const extra = [...hex.keys()].filter((a) => !tmap.has(a)).length;
const tEdges = new Set(truth.edges.map(([a, b]) => `${BigInt(a)}>${BigInt(b)}`));
const sample = new Set([...new Set(truth.edges.map(([a]) => BigInt(a)))].filter((a) => hex.has(a)).slice(0, 3000));
let eT = 0, eH = 0, eHit = 0; const t1 = performance.now();
for (const a of sample) {
  const c = await p.query.callees(s, a, { offset: 0, limit: 10000 });
  for (const e of (c.value ?? [])) { eH++; if (tEdges.has(`${a}>${BigInt(e.addr)}`)) eHit++; }
}
for (const e of tEdges) if (sample.has(BigInt(e.split('>')[0]))) eT++;
const calleeMs = (performance.now() - t1) / Math.max(1, sample.size);
const r = { binary: bin, truthFunctions: tmap.size, hexFunctions: hex.size, boundaryRecall: bHit / tmap.size, boundaryPrecision: hex.size ? (hex.size - extra) / hex.size : 0,
  namedRate: nNamed / tmap.size, nameCorrect: nHit / tmap.size, nameWrong: nWrong, callEdgeRecall: eT ? eHit / eT : null, callEdgePrecision: eH ? eHit / eH : null,
  openToFunctionListMs: Math.round(openMs), calleeQueryMsAvg: +calleeMs.toFixed(2), profile: p.profile, misses };
await p.close();
fs.writeFileSync(outPath, JSON.stringify(r, (k, v) => typeof v === 'bigint' ? '0x' + v.toString(16) : v, 1));
console.log(JSON.stringify({ ...r, misses: undefined, profile: undefined }));
process.exit(0);
