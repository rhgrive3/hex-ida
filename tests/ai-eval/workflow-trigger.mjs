import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';

const text = fs.readFileSync(new URL('../../.github/workflows/ai-eval-contract.yml', import.meta.url), 'utf8');
const circle = fs.readFileSync(new URL('../../.circleci/config.yml', import.meta.url), 'utf8');

function pathsFor(section) {
  const lines = text.split(/\r?\n/);
  const start = lines.findIndex((line) => line === `  ${section}:`);
  assert.notEqual(start, -1, `missing ${section} trigger`);
  const paths = [];
  let inPaths = false;
  for (let i = start + 1; i < lines.length; i++) {
    const line = lines[i];
    if (/^  [A-Za-z_]/.test(line) && !line.startsWith('    ')) break;
    if (line === '    paths:') { inPaths = true; continue; }
    if (!inPaths) continue;
    const m = line.match(/^      - ['"]?(.+?)['"]?$/);
    if (m) paths.push(m[1]);
    else if (line.trim() && !line.startsWith('      ')) break;
  }
  return new Set(paths);
}

const required = [
  'js/ai/**',
  'js/agent/**',
  'js/query/**',
  'js/gemini.js',
  'js/goalc.js',
  'js/semantic-evidence.js',
  'worker.js',
];

// Intended trigger set: GitHub runs this workflow only for main pushes and manual
// dispatch. Pull-request coverage belongs to the CircleCI ai-eval-contract job,
// which runs the same commands and is a superset of the old PR run.
assert.doesNotMatch(text, /^  pull_request:/m, 'ai-eval-contract must not auto-run on pull_request; CircleCI owns PR coverage');
assert.match(text, /^  workflow_dispatch:/m, 'exact-SHA manual dispatch must remain');
const pushPaths = pathsFor('push');
for (const path of required) assert.ok(pushPaths.has(path), `push.paths must include ${path}`);

// PR routing now comes from the CircleCI impact filter, so it must still match
// a representative file for every required path.
const job = circle.match(/^  ai-eval-contract:\n([\s\S]*?)(?=^  [\w-]+:|^workflows:)/m)?.[1];
const circlePattern = job?.match(/circleci-impact\.sh main-and-branch '([^']+)'/)?.[1];
assert.ok(circlePattern, 'CircleCI ai-eval impact filter must be readable');
for (const path of required) {
  const sample = path.endsWith('/**') ? `${path.slice(0, -2)}probe.js` : path;
  const result = spawnSync('grep', ['-Eq', circlePattern], { input: `${sample}\n`, encoding: 'utf8' });
  assert.equal(result.status, 0, `CircleCI ai-eval must route ${path} (sample ${sample})`);
}

// Both providers run one shared lane; editing it must trigger both.
const LANE = 'scripts/ci/lanes/ai-eval-contract.sh';
for (const provider of [text, job]) assert.ok(provider.includes(`bash ${LANE}`), `both providers must run ${LANE}`);
assert.ok(pushPaths.has(LANE));
assert.equal(spawnSync('grep', ['-Eq', circlePattern], { input: `${LANE}\n` }).status, 0);

console.log('AI evaluation workflow trigger coverage PASS (push main + dispatch; PR routed by CircleCI)');
