// node cf-compile.mjs <dumpdir> <outdir> <shard> <nshards> [noraw]
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
const R = process.env.HEXR || new URL('../../..', import.meta.url).pathname.replace(/\/$/, '');
const H = path.dirname(new URL(import.meta.url).pathname);
const { formatCleanViewLines } = await import(R + '/js/decompiler/clean-view.js');
const { idaStyleLines } = await import(R + '/js/decompiler/ida-style.js');
const { stringLookup } = await import(R + '/js/decompiler/string-literals.js');
const [dir, outDir, shard, nshards, noraw] = process.argv.slice(2);
fs.mkdirSync(outDir, { recursive: true });
const defs = fs.readFileSync(path.join(H, 'ida-defs.h'), 'utf8');
const revive = (k, v) => (v && typeof v === 'object' && '__big' in v) ? BigInt(v.__big) : v;
const txt = (l) => typeof l === 'string' ? l : (l.kind === 'blank' ? '' : '    '.repeat(l.indent || 0) + (l.text ?? ''));
const files = fs.readdirSync(dir).filter((x) => x.endsWith('.json')).sort().filter((_, i) => i % Number(nshards) === Number(shard));
const tmp = path.join(outDir, `tmp${shard}.c`);
const check = (text) => {
  fs.writeFileSync(tmp, text);
  const r = spawnSync('aarch64-linux-gnu-gcc', ['-fsyntax-only', '-w', '-std=gnu11', tmp], { encoding: 'utf8', timeout: 60000 });
  return r.status === 0 ? null : String(r.stderr).split('\n').filter((l) => /error/.test(l)).slice(0, 3).join('\n');
};
for (const f of files) {
  const d = JSON.parse(fs.readFileSync(path.join(dir, f), 'utf8'), revive);
  const res = {};
  for (const fn of d.functions) {
    if (!fn.lines) continue;
    const stringAt = stringLookup(new Map(Object.entries(fn.strings || {}).map(([k, v]) => [BigInt(k), v])));
    const cleaned = formatCleanViewLines(fn.lines, { hideTypedefPrelude: false, elideDeadSpills: true, foldCalleeSavedSpills: true, refineAppleSwift: true });
    const base = Array.isArray(cleaned?.lines) ? cleaned.lines : fn.lines;
    const ida = idaStyleLines(base, { hideCompilePrelude: false, hideHelpers: false, stringAt }).lines.map(txt).join('\n');
    const raw = noraw ? null : check(fn.pseudocode ?? fn.lines.map(txt).join('\n'));
    res[fn.address] = { name: fn.name, raw: noraw ? undefined : raw, ida: check(defs + ida) };
  }
  fs.writeFileSync(path.join(outDir, f), JSON.stringify(res));
}
