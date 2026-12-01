#!/usr/bin/env node
import fs from 'node:fs';
import path from 'node:path';

const argv = process.argv.slice(2);
function getOpt(name, fallback = null) {
  const idx = argv.indexOf(name);
  return idx >= 0 ? argv[idx + 1] : fallback;
}

const manifestPath = path.resolve(getOpt('--manifest', 'benchmarks/public/codefuse-arm64/manifest.json'));
const outRoot = path.resolve(getOpt('--out', '/tmp/codefuse-shards'));
const shards = Number(getOpt('--shards', '10'));
const onlyShard = getOpt('--only-shard', null);

if (!Number.isSafeInteger(shards) || shards < 1 || shards > 64) {
  throw new Error(`Invalid --shards: ${shards}`);
}

const suiteRoot = path.dirname(manifestPath);
const manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8'));
const cases = manifest.cases ?? [];

fs.mkdirSync(outRoot, { recursive: true });

for (let i = 0; i < shards; i++) {
  if (onlyShard !== null && Number(onlyShard) !== i) continue;
  const shardCases = cases.filter((_, idx) => idx % shards === i);
  const shardDir = path.join(outRoot, `shard-${i}`);
  fs.rmSync(shardDir, { recursive: true, force: true });
  fs.mkdirSync(path.join(shardDir, 'inputs'), { recursive: true });

  for (const c of shardCases) {
    const srcBin = path.join(suiteRoot, c.binary);
    const dstBin = path.join(shardDir, c.binary);
    fs.mkdirSync(path.dirname(dstBin), { recursive: true });
    fs.copyFileSync(srcBin, dstBin);

    const srcRef = path.join(suiteRoot, c.reference.path);
    const dstRef = path.join(shardDir, c.reference.path);
    fs.mkdirSync(path.dirname(dstRef), { recursive: true });
    fs.copyFileSync(srcRef, dstRef);
  }

  const shardManifest = {
    ...manifest,
    cases: shardCases,
  };
  fs.writeFileSync(path.join(shardDir, 'manifest.json'), `${JSON.stringify(shardManifest, null, 2)}\n`);
  console.log(`shard-${i}: ${shardCases.length} cases -> ${shardDir}`);
}
