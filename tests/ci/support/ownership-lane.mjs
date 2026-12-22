// Executes the real ownership lane and returns the commands it ran, so routing
// tests observe behavior instead of matching workflow text (CI-LANE-SINGLE-SOURCE).
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../..');
const SCRIPT = path.join(ROOT, 'scripts/ci/lanes/phase-ownership.sh');
export const LANE = 'scripts/ci/lanes/phase-ownership.sh';
export const githubWorkflow = (phase) => `.github/workflows/phase${phase}-ownership.yml`;
export const BASE = '1'.repeat(40);
export const HEAD = '2'.repeat(40);

// The run block of the manual GitHub fallback, with its inputs bound as declared.
function githubInvocation(phase, branch) {
  const text = fs.readFileSync(path.join(ROOT, githubWorkflow(phase)), 'utf8');
  const step = text.split('\n      - ').find((block) => block.includes('phase-ownership.sh" '));
  if (!step) throw new Error(`${githubWorkflow(phase)} does not run ${LANE}`);
  const env = Object.fromEntries([...step.matchAll(/^          ([A-Z_]+): \$\{\{ (.+) \}\}$/gm)].map(([, name, expression]) => {
    const value = { 'inputs.base': BASE, 'inputs.head': HEAD, "inputs.head_ref || ''": branch }[expression];
    if (value === undefined) throw new Error(`unexpected ownership input: ${expression}`);
    return [name, value];
  }));
  return { args: ['-c', step.split('        run: |\n')[1].replace(/^ {10}/gm, '')], env };
}

/**
 * @param {7|8} phase
 * @param {string} branch
 * @param {{via?: string, changed?: string[], fail?: string}} options `via` is LANE
 *   or the GitHub workflow path; `fail` makes the matching node command exit 1.
 */
export function runOwnershipLane(phase, branch, { via = LANE, changed = [], fail = '' } = {}) {
  const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'hex-ownership-lane-'));
  try {
    const log = path.join(temp, 'log');
    fs.writeFileSync(log, '');
    fs.writeFileSync(path.join(temp, 'changed'), changed.map((file) => `${file}\n`).join(''));
    // Inline route programs run for real; validators are recorded. Negative
    // controls must be rejected, as the real validators do.
    fs.writeFileSync(path.join(temp, 'node'), `#!/bin/bash
case "$1" in -e|--input-type=module) exec "$REAL_NODE" "$@" ;; esac
line=node; for arg in "$@"; do case "$arg" in --*|tools/*|tests/*) line+=" $arg" ;; *) line+=" \\"$arg\\"" ;; esac; done
printf '%s\\n' "$line" >> "$LANE_LOG"
if [[ -n "$LANE_FAIL" && "$line" == *"$LANE_FAIL"* ]]; then exit 1; fi
case "$line" in
  *'js/semantics/ir/nodes.js'*|*'js/semantics/ssa/build.js'*|*'js/ui/product.js'*) exit 1 ;;
  *inventory.mjs*|*analysis-roadmap/ownership.mjs*|*"node tools/validation/scpa-integration-ownership.mjs"*) printf 'PROJECTED' ;;
esac
`, { mode: 0o755 });
    fs.writeFileSync(path.join(temp, 'git'), `#!/bin/bash
case "$*" in
  "show "*":${LANE}") cat "$LANE_SCRIPT" ;;
  "diff --name-only --diff-filter=ACMR ${BASE}...${HEAD}") cat "$LANE_CHANGED" ;;
  *) exit 9 ;;
esac
`, { mode: 0o755 });
    const direct = { args: [SCRIPT, String(phase)], env: { OWNERSHIP_BASE_SHA: BASE, OWNERSHIP_HEAD_SHA: HEAD, OWNERSHIP_BRANCH: branch } };
    const { args, env } = via === LANE ? direct : githubInvocation(phase, branch);
    const result = spawnSync('bash', args, { cwd: ROOT, encoding: 'utf8', env: {
      ...process.env, ...env, PATH: `${temp}${path.delimiter}${process.env.PATH}`, REAL_NODE: process.execPath,
      LANE_LOG: log, LANE_FAIL: fail, LANE_SCRIPT: SCRIPT, LANE_CHANGED: path.join(temp, 'changed'),
      RUNNER_TEMP: temp, GITHUB_SHA: '3'.repeat(40),
    } });
    return { status: result.status, stderr: result.stderr, trace: fs.readFileSync(log, 'utf8') };
  } finally {
    fs.rmSync(temp, { recursive: true, force: true });
  }
}

/** Trace of a lane run that must succeed. */
export function ownershipLaneTrace(phase, branch, via = LANE) {
  const { status, stderr, trace } = runOwnershipLane(phase, branch, { via });
  if (status !== 0) throw new Error(`${via} failed for ${branch}: ${stderr}`);
  return trace;
}
