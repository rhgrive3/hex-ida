#!/usr/bin/env node
/**
 * Single source of truth for "does this change need Cross-binary accuracy?".
 *
 * The canonical pattern list is `on.push.paths` of
 * .github/workflows/cross-binary-accuracy.yml. The PR dispatch job in
 * pr-fast-gate.yml evaluates the PR diff against that same list (GitHub
 * semantics: ordered patterns, `!` negates, the last matching pattern wins),
 * so PR and push triggering can no longer drift apart.
 *
 *   node scripts/accuracy-trigger-paths.mjs --base <sha> --head <sha>
 *     -> prints `relevant=true|false` (to $GITHUB_OUTPUT when set).
 */
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const ROOT = path.resolve(fileURLToPath(new URL('..', import.meta.url)));
const WORKFLOW = '.github/workflows/cross-binary-accuracy.yml';

export function accuracyTriggerPatterns(root = ROOT) {
  const lines = fs.readFileSync(path.join(root, WORKFLOW), 'utf8').split('\n');
  const push = lines.findIndex((line) => line === '  push:');
  if (push < 0) throw new Error('cross-binary accuracy workflow has no on.push');
  const pathsAt = lines.findIndex((line, index) => index > push && line === '    paths:');
  if (pathsAt < 0) throw new Error('cross-binary accuracy workflow has no on.push.paths');
  const patterns = [];
  for (const line of lines.slice(pathsAt + 1)) {
    if (/^\s*#/.test(line) || line.trim() === '') continue;
    if (/^\S|^ {1,4}\S/.test(line) && !/^ {4}-\s/.test(line)) break; // next YAML key
    const single = line.match(/^ {4}(?:  )?- '((?:[^']|'')*)'\s*(?:#.*)?$/);
    const double = line.match(/^ {4}(?:  )?- ("(?:[^"\\]|\\.)*")\s*(?:#.*)?$/);
    if (single) patterns.push(single[1].replace(/''/g, "'"));
    else if (double) patterns.push(JSON.parse(double[1]));
    else throw new Error('unsupported cross-binary accuracy push path: ' + line);
  }
  if (patterns.length === 0) throw new Error('cross-binary accuracy push paths are empty');
  return patterns;
}

export function globToRegExp(glob) {
  let out = '';
  for (let i = 0; i < glob.length; i++) {
    const ch = glob[i];
    if (ch === '*' && glob[i + 1] === '*') {
      // #10194 B-R5-001: **/b.js may skip directories but cannot match
      // notb.js (tests/ci/issue-10194-build-audit.test.mjs).
      if ((i === 0 || glob[i - 1] === '/') && glob[i + 2] === '/') {
        out += '(?:[^/]+/)*';
        i += 2;
      } else {
        out += '.*';
        i += 1;
      }
    } else if (ch === '*') out += '[^/]*';
    else if (ch === '?') out += '[^/]';
    else out += ch.replace(/[.+^${}()|[\]\\]/g, '\\$&');
  }
  return new RegExp(`^${out}$`, 's');
}

export function matchesTrigger(file, patterns) {
  let included = false;
  for (const pattern of patterns) {
    const negated = pattern.startsWith('!');
    if (globToRegExp(negated ? pattern.slice(1) : pattern).test(file)) included = !negated;
  }
  return included;
}

export function changeNeedsAccuracy(files, patterns) {
  return files.some((file) => matchesTrigger(file, patterns));
}

const isMain = Boolean(process.argv[1]) && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href;
if (isMain) {
  const args = process.argv.slice(2);
  const arg = (flag) => { const i = args.indexOf(flag); return i >= 0 ? args[i + 1] : null; };
  const base = arg('--base');
  const head = arg('--head');
  if (!/^[0-9a-f]{40}$/.test(String(base)) || !/^[0-9a-f]{40}$/.test(String(head))) {
    console.error('Usage: accuracy-trigger-paths.mjs --base <40-hex sha> --head <40-hex sha>');
    process.exit(2);
  }
  // Same file set GitHub uses for a pull_request paths filter (three-dot diff).
  const diff = spawnSync('git', ['diff', '--no-renames', '--name-only', '-z', `${base}...${head}`], { cwd: ROOT, encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 });
  if (diff.status !== 0) {
    console.error(`git diff failed: ${diff.stderr}`);
    process.exit(1); // fail closed: never silently skip accuracy on an unreadable diff
  }
  const files = diff.stdout.split('\0').filter(Boolean);
  const relevant = changeNeedsAccuracy(files, accuracyTriggerPatterns());
  const line = `relevant=${relevant}\n`;
  if (process.env.GITHUB_OUTPUT) fs.appendFileSync(process.env.GITHUB_OUTPUT, line);
  process.stdout.write(`${files.length} changed file(s); ${line}`);
}
