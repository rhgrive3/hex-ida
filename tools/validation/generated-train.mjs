import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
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
export function sourceFingerprint(cwd = process.cwd()) {
  const records = names(['ls-tree', '-r', '-z', '--full-tree', 'HEAD'], cwd);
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
    if (changed.length) git(['add', '--', ...changed]);
    console.log(changed.length ? 'true' : 'false');
  } else {
    throw Error('Usage: generated-train.mjs plan | stage | verify-published <source> <ref> <tree>');
  }
}
