// node he.mjs <shard> <nshards> <outdir> [stage]  stage=dump|eval
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
const R = process.env.HEXR || new URL('../../..', import.meta.url).pathname.replace(/\/$/, '');
const [shard, nshards, outDir, stage = 'all'] = process.argv.slice(2);
const corpus = JSON.parse(fs.readFileSync(R + '/benchmarks/public/humaneval-decompile/corpus.json', 'utf8'));
const jobs = [];
for (const t of corpus.tasks) for (const o of corpus.opts) jobs.push({ t, o });
const mine = jobs.filter((_, i) => i % Number(nshards) === Number(shard));
const cc = (src, exe, opt) => spawnSync('aarch64-linux-gnu-gcc', [`-${opt}`, '-w', '-o', exe, src, '-lm'], { encoding: 'utf8', timeout: 60000 });
const run = (exe) => spawnSync('qemu-aarch64', ['-L', '/usr/aarch64-linux-gnu', exe], { encoding: 'utf8', timeout: 10000 });
for (const { t, o } of mine) {
  const dir = path.join(outDir, `${t.id}-${o}`);
  fs.mkdirSync(dir, { recursive: true });
  if (stage === 'all' || stage === 'dump') {
    const src = path.join(dir, 'orig.c'); const exe = path.join(dir, 'orig.elf');
    fs.writeFileSync(src, `${t.funcDep}\n${t.func}\n\n${t.test}\n`);
    const b = cc(src, exe, o);
    if (b.status !== 0) { fs.writeFileSync(path.join(dir, 'state'), 'ORIG_BUILD_FAIL'); continue; }
    const r = run(exe);
    if (r.status !== 0) { fs.writeFileSync(path.join(dir, 'state'), 'ORIG_FAIL'); continue; }
    const d = spawnSync(process.execPath, [path.join(path.dirname(new URL(import.meta.url).pathname), 'dump.mjs'), exe, path.join(dir, 'dump.json'), t.funcName], { encoding: 'utf8', timeout: 180000 });
    fs.writeFileSync(path.join(dir, 'state'), d.status === 0 ? 'DUMPED' : 'DUMP_FAIL');
  }
}
