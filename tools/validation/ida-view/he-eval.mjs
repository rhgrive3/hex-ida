// node he-eval.mjs <shard> <nshards> <hedir> <tag>   -> writes <case>/<tag>.json {raw, ida}
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
const R = process.env.HEXR || new URL('../../..', import.meta.url).pathname.replace(/\/$/, '');
const H = path.dirname(new URL(import.meta.url).pathname);
const { formatCleanViewLines } = await import(R + '/js/decompiler/clean-view.js');
const { idaStyleLines } = await import(R + '/js/decompiler/ida-style.js');
const { stringLookup } = await import(R + '/js/decompiler/string-literals.js');
const [shard, nshards, heDir, tag, onlyIda] = process.argv.slice(2);
const corpus = JSON.parse(fs.readFileSync(R + '/benchmarks/public/humaneval-decompile/corpus.json', 'utf8'));
const tasks = new Map(corpus.tasks.map((t) => [t.id, t]));
const defs = fs.readFileSync(path.join(H, 'ida-defs.h'), 'utf8');
const revive = (k, v) => (v && typeof v === 'object' && '__big' in v) ? BigInt(v.__big) : v;
const txt = (l) => typeof l === 'string' ? l : (l.kind === 'blank' ? '' : '    '.repeat(l.indent || 0) + (l.text ?? ''));
const cc = (src, exe) => spawnSync('aarch64-linux-gnu-gcc', ['-O0', '-w', '-o', exe, src, '-lm'], { encoding: 'utf8', timeout: 60000 });
const run = (exe) => spawnSync('qemu-aarch64', ['-L', '/usr/aarch64-linux-gnu', exe], { encoding: 'utf8', timeout: 10000 });
const dirs = fs.readdirSync(heDir).sort().filter((_, i) => i % Number(nshards) === Number(shard));
const evalText = (dir, name, t, text) => {
  const src = path.join(dir, name + '.c'); const exe = path.join(dir, name + '.elf');
  fs.writeFileSync(src, `${t.funcDep}\n${text}\n\n${t.test}\n`);
  const b = cc(src, exe);
  if (b.status !== 0) return { state: 'COMPILE_FAIL', log: String(b.stderr).split('\n').filter((l) => /error/.test(l)).slice(0, 4).join('\n') };
  const r = run(exe);
  if (r.error || r.signal === 'SIGTERM') return { state: 'RUN_TIMEOUT' };
  return { state: r.status === 0 ? 'PASS' : 'RUN_FAIL', code: r.status, signal: r.signal };
};
for (const d of dirs) {
  const dir = path.join(heDir, d);
  if (!fs.existsSync(path.join(dir, 'state')) || fs.readFileSync(path.join(dir, 'state'), 'utf8') !== 'DUMPED') continue;
  const t = tasks.get(d.replace(/-O\d$/, ''));
  const dump = JSON.parse(fs.readFileSync(path.join(dir, 'dump.json'), 'utf8'), revive);
  const fn = dump.functions.find((f) => f.name === t.funcName);
  if (!fn || !fn.lines) continue;
  const res = {};
  if (!onlyIda) res.raw = evalText(dir, 'raw', t, fn.pseudocode ?? fn.lines.map(txt).join('\n'));
  const stringAt = stringLookup(new Map(Object.entries(fn.strings || {}).map(([k, v]) => [BigInt(k), v])));
  const cleaned = formatCleanViewLines(fn.lines, { hideTypedefPrelude: false, elideDeadSpills: true, foldCalleeSavedSpills: true, refineAppleSwift: true });
  const base = Array.isArray(cleaned?.lines) ? cleaned.lines : fn.lines;
  const ida = idaStyleLines(base, { hideCompilePrelude: false, hideHelpers: false, stringAt, structure: process.env.NOSTRUCT ? false : true }).lines.map(txt).join('\n');
  fs.writeFileSync(path.join(dir, tag + '.txt'), ida);
  res.ida = evalText(dir, tag, t, defs + ida);
  res.sm = /__hex_state/.test(fn.lines.map(txt).join('\n'));
  fs.writeFileSync(path.join(dir, tag + '.json'), JSON.stringify(res));
}
