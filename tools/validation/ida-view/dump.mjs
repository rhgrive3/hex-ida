// usage: node dump.mjs <binary> <out.json>  -- raw decompile lines per function
import fs from 'node:fs';
const R = process.env.HEXR || new URL('../../..', import.meta.url).pathname.replace(/\/$/, '');
const { openProduct } = await import(R + '/tools/validation/public-benchmark/product-host.mjs');
const { loadStringLiteralsForApp } = await import(R + '/js/decompiler/string-literals.js');
const [bin, out, only] = process.argv.slice(2);
const p = await openProduct(bin);
const snap = await p.query.snapshot();
const fns = [];
let off = 0;
for (;;) { const pg = await p.query.functions(snap, {}, { offset: off, limit: 1000 }); fns.push(...(pg.value ?? [])); if (pg.page?.next == null) break; off = pg.page.next; }
const res = [];
for (const fn of fns) {
  if (only && fn.name !== only) continue;
  try {
    const r = await p.query.decompile(await p.query.snapshot(), fn.address);
    const v = r?.value; if (!v) continue;
    const lines = v.lines ?? String(v.pseudocode ?? v.code ?? '').split('\n');
    let strings = {};
    try { const m = await loadStringLiteralsForApp(p.app, lines); for (const [k, s] of m) strings[String(k)] = s; } catch {}
    let syms = {};
    res.push({ address: String(fn.address), name: fn.name, lines, strings, pseudocode: v.pseudocode ?? null });
  } catch (e) { res.push({ address: String(fn.address), name: fn.name, error: String(e?.message || e) }); }
}
// symbol names for addresses mentioned
const symAt = {};
for (const f of res) for (const l of f.lines || []) { const t = typeof l === 'string' ? l : l.text || ''; for (const m of t.matchAll(/(?:global|sub|loc)_([0-9A-Fa-f]+)/g)) { const a = parseInt(m[1], 16); try { const n = p.app.symbols?.nameAt?.(a); if (n) symAt[a] = n; } catch {} } }
fs.writeFileSync(out, JSON.stringify({ functions: res, symAt }, (k, v) => typeof v === "bigint" ? { __big: v.toString() } : v));
await p.close();
process.exit(0);
