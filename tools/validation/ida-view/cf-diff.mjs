// node cf-diff.mjs <dumpdir> <outdir> <shard> <nshards> <filter> [noraw]
// runs every function (raw TU and IDA view TU) with fixed inputs under qemu and records outputs
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
const R = process.env.HEXR || new URL('../../..', import.meta.url).pathname.replace(/\/$/, '');
const H = path.dirname(new URL(import.meta.url).pathname);
const { formatCleanViewLines } = await import(R + '/js/decompiler/clean-view.js');
const { idaStyleLines } = await import(R + '/js/decompiler/ida-style.js');
const { stringLookup } = await import(R + '/js/decompiler/string-literals.js');
const [dir, outDir, shard, nshards, filt, noraw] = process.argv.slice(2);
fs.mkdirSync(outDir, { recursive: true });
const defs = fs.readFileSync(path.join(H, 'ida-defs.h'), 'utf8');
const revive = (k, v) => (v && typeof v === 'object' && '__big' in v) ? BigInt(v.__big) : v;
const txt = (l) => typeof l === 'string' ? l : (l.kind === 'blank' ? '' : '    '.repeat(l.indent || 0) + (l.text ?? ''));
const files = fs.readdirSync(dir).filter((x) => x.endsWith('.json') && x.includes(filt)).sort().filter((_, i) => i % Number(nshards) === Number(shard));
const work = path.join(outDir, `w${shard}`);
fs.mkdirSync(work, { recursive: true });
const splitTop = (s) => { const out = []; let d = 0, last = 0; for (let i = 0; i < s.length; i++) { const c = s[i]; if ('([{'.includes(c)) d++; else if (')]}'.includes(c)) d--; else if (c === ',' && d === 0) { out.push(s.slice(last, i)); last = i + 1; } } out.push(s.slice(last)); return out.map((x) => x.trim()).filter(Boolean); };
function lastSig(text) {
  const ls = text.split('\n');
  let sig = null;
  for (let i = 0; i < ls.length - 1; i++) {
    if (/^[A-Za-z_][\w\s*:~$]*\(.*\)\s*$/.test(ls[i]) && ls[i + 1].trim() === '{' && !/^(?:if|while|for|switch)\b/.test(ls[i])) sig = ls[i].trim();
  }
  if (!sig) return null;
  const open = sig.indexOf('(');
  const head = sig.slice(0, open).trim();
  const name = /([A-Za-z_][A-Za-z0-9_]*)$/.exec(head)?.[1];
  const ret = head.slice(0, head.length - (name?.length ?? 0)).replace(/\b(?:static|inline|extern)\b/g, '').trim();
  const inner = sig.slice(open + 1, sig.lastIndexOf(')')).trim();
  const params = inner === '' || inner === 'void' ? [] : splitTop(inner).map((p) => p.replace(/\s*\b[A-Za-z_][A-Za-z0-9_]*$/, '').trim());
  return { name, ret, params };
}
function driver(sig) {
  const sets = [
    sig.params.map(() => '0ULL'),
    sig.params.map((_, k) => `${k + 1}ULL`),
    sig.params.map((_, k) => `(unsigned long long)(__hexd_buf[${k % 4}])`),
    sig.params.map((_, k) => (k === 0 ? '(unsigned long long)(__hexd_buf[0])' : `${(k * 7) % 11}ULL`)),
    sig.params.map((_, k) => `${0xFFFFFFF0 + k}ULL`),
  ];
  const call = (set) => `${sig.name}(${set.map((a, k) => `(${sig.params[k]})(${a})`).join(', ')})`;
  const isVoid = /^void$/.test(sig.ret);
  const show = (set) => isVoid ? `${call(set)}; printf("void\\n");` : `{ __typeof__(${call(set)}) __r = ${call(set)}; unsigned long long __v = 0; memcpy(&__v, &__r, sizeof(__r) < 8 ? sizeof(__r) : 8); printf("%llx\\n", __v & (sizeof(__r) >= 8 ? ~0ULL : ((1ULL << (8 * sizeof(__r))) - 1) & 0xFFFFFFFFULL)); }`;
  return `\n#undef main\n#include <stdio.h>\n#include <string.h>\n#include <stdlib.h>\nstatic unsigned char __hexd_buf[4][65536] __attribute__((aligned(16)));\nint main(int argc, char **argv) { int k = atoi(argv[1]); setvbuf(stdout, 0, _IONBF, 0);\n${sets.map((s, i) => `  if (k == ${i}) ${show(s)}`).join('\n')}\n  return 0; }\n`;
}
function runAll(tag, text) {
  const sig = lastSig(text);
  if (!sig || !sig.name) return { state: 'NOSIG' };
  if (sig.name === 'main') text = '#define main __hex_target_main\n' + text;
  const name = sig.name === 'main' ? '__hex_target_main' : sig.name;
  const src = path.join(work, tag + '.c');
  const exe = path.join(work, tag + '.elf');
  fs.writeFileSync(src, text + driver({ ...sig, name }));
  const b = spawnSync('aarch64-linux-gnu-gcc', ['-O0', '-w', '-std=gnu11', '-o', exe, src, '-lm', '-lpthread'], { encoding: 'utf8', timeout: 60000 });
  if (b.status !== 0) return { state: 'COMPILE_FAIL' };
  const outs = [];
  for (let k = 0; k < 5; k++) {
    const r = spawnSync('qemu-aarch64', ['-L', '/usr/aarch64-linux-gnu', exe, String(k)], { encoding: 'utf8', timeout: 3000, cwd: work, input: '' });
    outs.push(r.error || r.signal === 'SIGTERM' ? 'TIMEOUT' : `${r.status}|${r.signal}|${String(r.stdout).slice(-2000)}`);
  }
  return { state: 'RAN', outs };
}
for (const f of files) {
  const d = JSON.parse(fs.readFileSync(path.join(dir, f), 'utf8'), revive);
  const res = {};
  for (const fn of d.functions) {
    if (!fn.lines) continue;
    const stringAt = stringLookup(new Map(Object.entries(fn.strings || {}).map(([k, v]) => [BigInt(k), v])));
    const cleaned = formatCleanViewLines(fn.lines, { hideTypedefPrelude: false, elideDeadSpills: true, foldCalleeSavedSpills: true, refineAppleSwift: true });
    const base = Array.isArray(cleaned?.lines) ? cleaned.lines : fn.lines;
    const ida = idaStyleLines(base, { hideCompilePrelude: false, hideHelpers: false, stringAt }).lines.map(txt).join('\n');
    res[fn.address] = { name: fn.name, ida: runAll('ida', defs + ida) };
    if (!noraw) res[fn.address].raw = runAll('raw', fn.lines.map(txt).join('\n'));
  }
  fs.writeFileSync(path.join(outDir, f), JSON.stringify(res));
}
