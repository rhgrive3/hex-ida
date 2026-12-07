import { execFileSync } from 'node:child_process';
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
  const [mode, base] = process.argv.slice(2);
  if (mode === 'plan') {
    if (!/^[0-9a-f]{40}$/.test(base || '')) throw Error('Expected exact base SHA');
    const paths = names(['diff', '--name-only', '--no-renames', '-z', base, 'HEAD']);
    console.log(needsTrain(paths) ? 'true' : 'false');
  } else if (mode === 'stage') {
    const changed = inspectProjection();
    if (changed.length) git(['add', '--', ...changed]);
    console.log(changed.length ? 'true' : 'false');
  } else {
    throw Error('Usage: generated-train.mjs plan <before-sha> | stage');
  }
}
