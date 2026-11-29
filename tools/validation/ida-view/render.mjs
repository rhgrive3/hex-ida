// usage: node render.mjs <dumpdir> <outdir> [filter]  -> outdir/<case>.json {addr: text}
import fs from 'node:fs';
import path from 'node:path';
const R = process.env.HEXR || new URL('../../..', import.meta.url).pathname.replace(/\/$/, '');
const { formatCleanViewLines } = await import(R + '/js/decompiler/clean-view.js');
const { idaStyleLines } = await import(R + '/js/decompiler/ida-style.js');
const { stringLookup } = await import(R + '/js/decompiler/string-literals.js');
const [dir, outDir, filt] = process.argv.slice(2);
fs.mkdirSync(outDir, { recursive: true });
const revive = (k, v) => (v && typeof v === 'object' && '__big' in v) ? BigInt(v.__big) : v;
const txt = (l) => typeof l === 'string' ? l : ('    '.repeat(l.indent || 0) + (l.text ?? ''));
for (const f of fs.readdirSync(dir).filter((x) => x.endsWith('.json') && (!filt || x.includes(filt)))) {
  const d = JSON.parse(fs.readFileSync(path.join(dir, f), 'utf8'), revive);
  const out = {};
  for (const fn of d.functions) {
    if (!fn.lines) continue;
    const stringAt = stringLookup(new Map(Object.entries(fn.strings || {}).map(([k, v]) => [BigInt(k), v])));
    const symbolFor = (a) => d.symAt?.[Number(a)] ?? null;
    const cleaned = formatCleanViewLines(fn.lines, { hideTypedefPrelude: true, elideDeadSpills: true, foldCalleeSavedSpills: true, refineAppleSwift: true });
    const base = Array.isArray(cleaned?.lines) ? cleaned.lines : fn.lines;
    const lines = idaStyleLines(base, { hideCompilePrelude: true, stringAt, symbolFor }).lines;
    out[fn.address] = { name: fn.name, text: lines.map(txt).join('\n') };
  }
  fs.writeFileSync(path.join(outDir, f), JSON.stringify(out));
}
