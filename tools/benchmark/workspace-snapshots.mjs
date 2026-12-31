// Dependency-free measurement of ordinary local workspace metadata boundaries.
// No browser, IndexedDB transaction, OS file I/O, third-party file or analyzer.
import assert from 'node:assert/strict';
import { cpus } from 'node:os';
import { performance } from 'node:perf_hooks';
import { fileURLToPath } from 'node:url';
import { observeWorkspaceRevision, measuredWorkspaceRevision } from './workspace-revision.mjs';

const root = fileURLToPath(new URL('../../', import.meta.url));
const sourceAtStart = observeWorkspaceRevision(root);
const { createHexProject, parseHexProject, exportHexProject, importHexProject } = await import('../../js/project/index.js');
const { serializeVersionProject, packVersion, unpackVersion } = await import('../../js/project/named-versions.js');
const labels = Array.from({length: 1024}, (_,i) =>
  ({address: String(i * 4), value: `見出し ${i} — page ${i % 32}`}));
const stamp = '2000-01-01T00:00:00.000Z', rounds = 32, warmup = 4;
const labelCopy = structuredClone(labels);
const commentAt = i => [{address: '0', value: `Revision ${i} / 本文`}];
const work = createHexProject({id:'workspace-pack-v1', binaryHash:'synthetic-text-only',
  userNames: labels, comments: commentAt(0)});
work.createdAt = work.updatedAt = stamp;
const encoder = new TextEncoder(), bytes = text => encoder.encode(text).length;
const samples = [], restoreSamples = [], exportSamples = [], importSamples = [];
const parts = new Map(), manifests = [];
let full = 0, manifestsBytes = 0, portableBytes = 0, ok = 0, portableOK = 0;

function verify(restored, i) {
  assert.deepEqual(restored.user.names, labelCopy);
  assert.deepEqual(restored.user.comments, commentAt(i));
  assert.equal(restored.binary.embedded, false);
  assert.equal(restored.binary.hash, 'synthetic-text-only');
  assert.equal(restored.id, 'workspace-pack-v1');
  assert.equal(restored.createdAt, stamp);
  assert.equal(restored.updatedAt, stamp);
}

async function packRound(i) {
  work.user.comments = commentAt(i);
  const start = performance.now();
  const text = serializeVersionProject(work), packed = await packVersion(text);
  return {ms: performance.now() - start, text, packed};
}

async function portableRound(i, measured) {
  work.user.comments = commentAt(i);
  const start = performance.now(), file = exportHexProject(work, 'synthetic.hexproj');
  const encoded = performance.now();
  const restored = await importHexProject(file);
  const decoded = performance.now();
  verify(restored, i);
  if (measured) {
    exportSamples.push(encoded - start);
    importSamples.push(decoded - encoded);
    portableBytes += file.size ?? file.byteLength;
    portableOK++;
  }
}

// Warm each measured boundary independently, outside timing samples.
for (let i = 0; i < warmup; i++) {
  const {packed} = await packRound(i);
  verify(parseHexProject(unpackVersion(packed.refs,packed.unique)),i);
}
for (let i = 0; i < rounds; i++) {
  const {ms,text,packed} = await packRound(i);
  samples.push(ms);
  full += bytes(text);
  for (const [id, fragment] of packed.unique) {
    if (parts.has(id)) assert.equal(parts.get(id),fragment);
    parts.set(id,fragment);
  }
  const manifest = {refs: packed.refs, manifestDigest: packed.manifestDigest};
  manifestsBytes += bytes(JSON.stringify(manifest));
  manifests.push(manifest);
}
// Check historical generations after packing the last one.
for (let i = 0; i < manifests.length; i++) {
  const start = performance.now();
  const restored = parseHexProject(unpackVersion(manifests[i].refs,parts));
  restoreSamples.push(performance.now() - start);
  verify(restored,i);
  ok++;
}
const uniqueBytes = [...parts.values()].reduce((s,f) => s + bytes(f),0);
const fraction = (uniqueBytes + manifestsBytes) / full;
// A deterministic logical JSON size guard, not a disk, RAM or speed threshold.
assert.ok(fraction < 0.25, `snapshot logical bytes must be <25% of full copies: ${fraction}`);

for (let i = 0; i < warmup; i++) await portableRound(i,false);
for (let i = 0; i < rounds; i++) await portableRound(i,true);

const summary = (scope, raw) => {
  const sorted = [...raw].sort((a,b)=>a-b);
  const percentile = q => sorted[Math.ceil(q * sorted.length) - 1];
  return {scope, unit:'ms', raw, p50:percentile(.50), p95:percentile(.95), max:sorted.at(-1)};
};
const sourceAtEnd = observeWorkspaceRevision(root);
console.log(JSON.stringify({
  schema:'workspace-snapshot-benchmark-v2', revision:measuredWorkspaceRevision(sourceAtStart, sourceAtEnd),
  checkout:{start:sourceAtStart, end:sourceAtEnd},
  runtime:{node:process.version,platform:process.platform,arch:process.arch,cpu:cpus()[0]?.model || 'unknown'},
  fixture:{kind:'deterministic-generated-text',labels:labels.length,generations:rounds,warmup},
  restored:ok, uniquePayloadBytes:uniqueBytes, manifestBytes:manifestsBytes,
  fullCopyBytes:full, logicalSizeRatio:fraction,
  portable:{restored:portableOK,totalFileBytes:portableBytes},
  processMemory:{scope:'whole benchmark Node process, peak RSS; not browser, retained heap or actual IndexedDB size',
    unit:'KiB',peakRSS:process.resourceUsage().maxRSS},
  timings:{
    save:summary('serialize+pack; warm Node wall time; informational only',samples),
    restore:summary('unpack+parse; warm Node wall time; informational only',restoreSamples),
    export:summary('portable export to File/Blob/bytes; no disk I/O',exportSamples),
    import:summary('portable import from File/Blob/bytes; no disk I/O',importSamples)
  }
},null,2));
