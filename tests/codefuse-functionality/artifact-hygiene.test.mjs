// Artifact hygiene and provenance contract for the CodeFuse lane.
//
// Committed evidence must describe the measurement, not the machine that ran
// it, and it must name a tree that actually reproduces it. Both properties have
// already been violated once (absolute compiler paths leaked into per-case
// records; the probe recorded a HEAD that predated the harness it ran), so they
// are enforced here rather than by convention.

import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import {
  summarizeDiagnostics,
  stripHostRoot,
} from '../../reports/investigations/codefuse-functionality/harness/compile.mjs';
import {
  loadHexManifest,
  selectProbeCases,
} from '../../reports/investigations/codefuse-functionality/harness/manifest.mjs';
import { runProbe } from '../../reports/investigations/codefuse-functionality/harness/probe.mjs';
import { failingChild } from './helpers.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(HERE, '../..');
const LANE_DIR = path.join(REPO_ROOT, 'reports/investigations/codefuse-functionality');
const MANIFEST_PATH = path.join(REPO_ROOT, 'benchmarks/public/codefuse-arm64/manifest.json');

// Shapes that identify a builder's filesystem rather than the measurement.
const HOST_PATH_PATTERNS = [
  /\/mnt\/[A-Za-z0-9._-]+\//,
  /\/home\/[A-Za-z0-9._-]+\//,
  /\/Users\/[A-Za-z0-9._-]+\//,
  /\/root\//,
  /[A-Za-z]:\\Users\\/,
];

const FIRST_ERROR_MESSAGE_LIMIT = 400;

function collectArtifactFiles(dir, found = []) {
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const target = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      if (entry.name === 'harness') continue;
      collectArtifactFiles(target, found);
    } else if (/\.(json|c)$/.test(entry.name)) {
      found.push(target);
    }
  }
  return found;
}

async function withTempArtifacts(count, fn) {
  const manifest = loadHexManifest(MANIFEST_PATH);
  const selection = selectProbeCases(manifest.cases, count);
  const artifactDirectory = fs.mkdtempSync(path.join(os.tmpdir(), 'codefuse-hygiene-artifacts-'));
  try {
    for (const entry of selection.cases) {
      const slug = String(entry.id).replace(/[^A-Za-z0-9._-]+/g, '_');
      fs.writeFileSync(
        path.join(artifactDirectory, `${slug}.json`),
        JSON.stringify({
          inputSha256: entry.binarySha256,
          functions: [
            {
              address: '0x1000',
              name: 'fn_1000',
              state: 'OK',
              completeness: 'complete',
              pseudocode: 'int fn_1000(void) {\n  return global_13FD8;\n}\n',
            },
          ],
        }),
      );
    }
    return await fn({ artifactDirectory, selected: selection.cases });
  } finally {
    fs.rmSync(artifactDirectory, { recursive: true, force: true });
  }
}

test('compiler diagnostics are reduced to platform-neutral paths', () => {
  const root = '/mnt/workspace/hex-ida';
  const absolute =
    `${root}/reports/investigations/codefuse-functionality/per-case/sources/case.c:21:15: `
    + "error: 'global_13FD8' undeclared (first use in this function)";

  const diagnostics = summarizeDiagnostics(`${absolute}\n`, { rootDir: root });

  assert.equal(diagnostics.errorCount, 1);
  assert.equal(diagnostics.firstError.line, 21);
  assert.equal(diagnostics.firstError.column, 15);
  assert.equal(diagnostics.firstErrorRaw.startsWith('reports/'), true, diagnostics.firstErrorRaw);
  assert.equal(diagnostics.firstErrorRaw.includes(root), false);
  for (const pattern of HOST_PATH_PATTERNS) {
    assert.doesNotMatch(diagnostics.firstErrorRaw, pattern);
  }

  // The helper is the single reduction point, so a caller that forgets rootDir
  // cannot smuggle the prefix back in through a different code path later.
  assert.equal(stripHostRoot(absolute, root).startsWith('reports/'), true);
  assert.equal(stripHostRoot(absolute, null), absolute);
});

test('a diagnostic line that fails to parse is still stripped of the host root', () => {
  const root = '/home/builder/hex';
  const unparseable = `${root}/reports/x.c: not a gcc diagnostic at all`;
  const diagnostics = summarizeDiagnostics(`${unparseable}\n`, { rootDir: root });
  assert.equal(diagnostics.errorCount, 0);
  assert.equal(diagnostics.firstErrorRaw, null);
});

test('committed lane artifacts carry no host-specific paths', () => {
  const files = collectArtifactFiles(LANE_DIR);

  const offenders = [];
  for (const file of files) {
    const text = fs.readFileSync(file, 'utf8');
    for (const pattern of HOST_PATH_PATTERNS) {
      const match = pattern.exec(text);
      if (match) offenders.push(`${path.relative(REPO_ROOT, file)} -> ${match[0]}`);
    }
  }
  assert.deepEqual(offenders, [], `host paths must not be committed:\n${offenders.join('\n')}`);
});

test('probe summary records explicit, clean provenance', async () => {
  await withTempArtifacts(1, async ({ artifactDirectory }) => {
    const { summary } = await runProbe({
      artifactDirectory,
      count: 1,
      writeArtifacts: false,
      spawnImpl: () => failingChild(),
      env: { ...process.env, CODEFUSE_LLM_DISABLED: '1' },
    });

    assert.match(summary.identity.headSha, /^[0-9a-f]{40}$/, 'headSha must be a commit SHA');
    assert.equal(
      Object.hasOwn(summary.identity, 'worktreeDirty'),
      true,
      'a recorded HEAD is meaningless without knowing whether the tree was clean',
    );
    assert.equal(typeof summary.identity.worktreeDirty, 'boolean');
  });
});

// The reduction above can only be host-neutral if the toolchain is not handed
// an absolute path in the first place. Assert the real invocation, not the
// intent: the compiler is driven from the repository root with relative paths,
// so its byte counts and quoted paths do not move with the checkout.
test('the raw lane invokes the compiler with repository-relative paths', async () => {
  await withTempArtifacts(5, async ({ artifactDirectory }) => {
    const invocations = [];
    const spawnImpl = (command, args, options) => {
      invocations.push({ command, args, cwd: options?.cwd });
      for (const arg of args.filter((value) => String(value).endsWith('.c'))) {
        assert.equal(
          fs.existsSync(path.resolve(options.cwd, arg)),
          true,
          `dry-run compiler input must be materialized before spawn: ${arg}`,
        );
      }
      return failingChild();
    };

    const { summary } = await runProbe({
      artifactDirectory,
      count: 5,
      writeArtifacts: false,
      spawnImpl,
      // Keep the repair lane out of the network entirely: the raw lane is what is
      // under test here.
      env: { ...process.env, CODEFUSE_LLM_DISABLED: '1' },
    });

    assert.equal(summary.counts.selected, 5);
    assert.ok(invocations.length > 0, 'the raw lane must actually invoke the compiler');

    const sourceArgs = invocations.flatMap((entry) => entry.args).filter((arg) => String(arg).endsWith('.c'));
    assert.ok(sourceArgs.length > 0, 'expected compiler source arguments');
    for (const arg of sourceArgs) {
      assert.equal(path.isAbsolute(arg), false, `compiler source argument must be repository-relative: ${arg}`);
      assert.equal(String(arg).includes('..'), false, `compiler source argument must stay inside the repository: ${arg}`);
    }

    for (const entry of invocations) {
      assert.equal(path.resolve(entry.cwd), path.resolve(REPO_ROOT), 'the toolchain must run from the repository root');
    }
  });
});

test('per-case records keep a bounded first failure instead of a full compiler log', async () => {
  await withTempArtifacts(1, async ({ artifactDirectory }) => {
    const longMsg = 'x'.repeat(FIRST_ERROR_MESSAGE_LIMIT + 150);
    const stderr = `case.c:21:15: error: ${longMsg}\ncase.c:22:1: error: second error\n`;
    const { perCase } = await runProbe({
      artifactDirectory,
      count: 1,
      writeArtifacts: false,
      spawnImpl: () => failingChild({ stderr }),
      env: { ...process.env, CODEFUSE_LLM_DISABLED: '1' },
    });

    assert.equal(perCase.length, 1);
    const record = perCase[0];
    const diagnostics = record.rawLane.preprocessed.diagnostics;

    assert.equal(record.rawLane.preprocessed.compileSucceeded, false);
    assert.ok(diagnostics.errorCount > 0);
    assert.ok(diagnostics.stderrBytes > 0, 'the size of the discarded log is still recorded');
    assert.ok(diagnostics.firstError.message.length <= FIRST_ERROR_MESSAGE_LIMIT);
    assert.equal(
      Object.hasOwn(diagnostics, 'stderr'),
      false,
      'the full compiler log must never be committed',
    );
  });
});
