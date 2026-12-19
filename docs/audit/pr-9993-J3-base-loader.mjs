// Shared helper for PR #9993 lane J3 replays: materialise a historical blob of a
// production module as a temporary sibling file (so its relative imports bind to
// the live neighbouring modules), import it, and remove it afterwards.
import { execFileSync } from 'node:child_process';
import { writeFileSync, rmSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

const repo = fileURLToPath(new URL('../../', import.meta.url));

export function gitShow(commit, path) {
  return execFileSync('git', ['-C', repo, 'show', `${commit}:${path}`], { encoding: 'utf8', maxBuffer: 1 << 27 });
}

export function blobOf(commit, path) {
  return execFileSync('git', ['-C', repo, 'rev-parse', `${commit}:${path}`], { encoding: 'utf8' }).trim();
}

export async function withHistoricalModule(commit, path, fn, { suffix = '', transform = (text) => text } = {}) {
  const live = new URL(`../../${path}`, import.meta.url);
  const name = path.split('/').pop();
  const temp = new URL(`./__pr9993_j3_${process.pid}_${commit.slice(0, 8)}_${name}`, live);
  writeFileSync(temp, transform(gitShow(commit, path)) + suffix);
  try {
    return await fn(await import(temp.href));
  } finally {
    rmSync(temp, { force: true });
  }
}

export async function liveModule(path) {
  return import(new URL(`../../${path}`, import.meta.url).href);
}
