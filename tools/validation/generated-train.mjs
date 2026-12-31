import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { isDeepStrictEqual } from 'node:util';
import { pathToFileURL } from 'node:url';
import { resolve } from 'node:path';
import {
  ALL_GENERATED_ARTIFACT_PATHS, SYNCED_GENERATED_DOC_PATHS,
  validateGeneratedOutputPr,
} from './generated-output-policy.mjs';

export const outputs = Object.freeze([
  ...ALL_GENERATED_ARTIFACT_PATHS, ...SYNCED_GENERATED_DOC_PATHS,
]);
const allowed = new Set(outputs);
function git(args, cwd = process.cwd()) {
  return execFileSync('git', args, { cwd, encoding: 'utf8', maxBuffer: 16 * 1024 * 1024 });
}
function names(args, cwd) {
  return git(args, cwd).split('\0').filter(Boolean);
}
export function needsTrain(paths) {
  return paths.length > 0 && paths.some(p => !allowed.has(p));
}
const trainArtifacts = ALL_GENERATED_ARTIFACT_PATHS.filter(p => p !== 'MANIFEST.json');
export function sourceFingerprint(cwd = process.cwd(), revision = 'HEAD') {
  const records = names(['ls-tree', '-r', '-z', '--full-tree', revision], cwd);
  const source = records.filter(record => !allowed.has(record.slice(record.indexOf('\t') + 1)));
  return createHash('sha256').update(source.join('\0') + '\0').digest('hex');
}
export function projectionMetadata(cwd = process.cwd()) {
  return {
    version: 1,
    sourceFingerprint: sourceFingerprint(cwd),
    artifactBlobs: Object.fromEntries(trainArtifacts.map(p =>
      [p, git(['hash-object', '--path=' + p, '--', p], cwd).trim()])),
  };
}
export function needsProjection(cwd = process.cwd()) {
  const fingerprint = sourceFingerprint(cwd);
  try {
    // MANIFEST.json is tracked on main. Only the merged train marker may
    // prove the checkout is current; a pending automation branch cannot (#10028).
    const marker = JSON.parse(git(['show', 'HEAD:MANIFEST.json'], cwd)).trainProjection;
    if (marker?.version !== 1 || marker.sourceFingerprint !== fingerprint) return true;
    return trainArtifacts.some(p =>
      marker.artifactBlobs?.[p] !== git(['rev-parse', 'HEAD:' + p], cwd).trim());
  } catch {
    // Missing/legacy/corrupt projection is never a reason to skip a rebuild.
    return true;
  }
}
// CI-TRAIN-PROVENANCE-ONLY: a main push that touches only docs, tests or CI
// rebuilds byte-identical artifacts, yet the manifest still differs in its
// commit label, timestamp and source fingerprint. Publishing that opened a
// full PR (~30 runner-minutes) with no product change: #10054, #10062, #10063,
// #10064, #10067, #10100 (6 of 42 trains). Skip it only when the rebuild has
// just proven every artifact and every other manifest field equal to HEAD.
// The old fingerprint stays on main, so the next main push rebuilds again and
// no source change can be lost. Anything unreadable, unmarked or otherwise
// different is published. Regression: generated-train.test.mjs.
function manifestContent(text) {
  const { generatedAt, baseCommit, trainProjection, ...content } = JSON.parse(text);
  if (typeof generatedAt !== 'string' || typeof baseCommit !== 'string'
    || trainProjection?.version !== 1 || typeof trainProjection.sourceFingerprint !== 'string') {
    throw Error('Manifest has no train provenance');
  }
  const { sourceFingerprint, ...projection } = trainProjection;
  return { content, projection };
}
export function isProvenanceOnly(changed, cwd = process.cwd()) {
  if (changed.length !== 1 || changed[0] !== 'MANIFEST.json') return false;
  try {
    const built = manifestContent(readFileSync(resolve(cwd, 'MANIFEST.json'), 'utf8'));
    const merged = manifestContent(git(['show', 'HEAD:MANIFEST.json'], cwd));
    return isDeepStrictEqual(built, merged) && trainArtifacts.every(p =>
      built.projection.artifactBlobs?.[p] === git(['rev-parse', 'HEAD:' + p], cwd).trim());
  } catch {
    return false; // Unproven equality is never a reason to drop a publication.
  }
}
// CI-TRAIN-SUPERSEDE: strict up-to-date protection means a train built from an
// older main can never merge, but #10077 stayed open for 31 hours and kept its
// CI alive. Select only exact publisher branches of this repository; the
// workflow then proves each source SHA is an ancestor of the published one.
export function supersededTrains(prs, source, repository) {
  if (!/^[0-9a-f]{40}$/.test(source) || !repository || !Array.isArray(prs)) throw Error('Invalid supersede request');
  return prs.flatMap(pr => {
    const sha = /^automation\/generated-([0-9a-f]{40})$/.exec(pr?.head?.ref ?? '')?.[1];
    return sha && sha !== source && pr.state === 'open' && pr.base?.ref === 'main'
      && pr.head.repo?.full_name === repository && Number.isSafeInteger(pr.number)
      && pr.labels?.some(label => label.name === 'generated-train') ? [{ number: pr.number, sha }] : [];
  });
}
export function verifyPublishedProjection(source, published, expectedTree, cwd = process.cwd()) {
  const parents = git(['rev-list', '--parents', '-n', '1', published], cwd).trim().split(' ');
  if (parents.length !== 2 || parents[1] !== source ||
      git(['rev-parse', published + '^{tree}'], cwd).trim() !== expectedTree) {
    throw Error('Existing generated branch does not match exact-source projection');
  }
}
export function inspectProjection(cwd = process.cwd()) {
  // Recreated untracked/deleted canonical outputs and build side effects
  // are errors, not silent partial publications.
  git(['ls-files', '--error-unmatch', '--', ...outputs], cwd);
  const deleted = names(['diff', '--name-only', '--diff-filter=D', '--no-renames', '-z', 'HEAD'], cwd);
  const untracked = names(['ls-files', '--others', '--exclude-standard', '-z'], cwd);
  const changed = names(['diff', '--name-only', '--no-renames', '-z', 'HEAD'], cwd);
  if (deleted.length || untracked.length) {
    throw Error('Generated build deleted/untracked paths: ' + [...deleted, ...untracked].join(', '));
  }
  const off = changed.filter(p => !allowed.has(p));
  if (off.length) throw Error('Generated build touched source: ' + off.join(', '));
  const result = validateGeneratedOutputPr({changedFiles: changed, labels: ['generated-train']});
  if (!result.ok) throw Error(result.errors.join('; '));
  return changed;
}
if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  const [mode, ...args] = process.argv.slice(2);
  if (mode === 'plan') {
    console.log(needsProjection() ? 'true' : 'false');
  } else if (mode === 'verify-published') {
    if (args.length !== 3) throw Error('Expected source SHA, published ref and tree SHA');
    verifyPublishedProjection(...args);
  } else if (mode === 'stage') {
    const changed = inspectProjection();
    if (isProvenanceOnly(changed)) {
      console.error('Rebuilt artifacts equal HEAD; only manifest provenance differs, nothing to publish.');
      console.log('false');
    } else {
      if (changed.length) git(['add', '--', ...changed]);
      console.log(changed.length ? 'true' : 'false');
    }
  } else if (mode === 'superseded') {
    if (args.length !== 2) throw Error('Expected source SHA and repository; open PR JSON on stdin');
    for (const { number, sha } of supersededTrains(JSON.parse(readFileSync(0, 'utf8')).flat(), ...args)) {
      console.log(number + ' ' + sha);
    }
  } else {
    throw Error('Usage: generated-train.mjs plan | stage | verify-published <source> <ref> <tree> | superseded <source> <repository>');
  }
}
