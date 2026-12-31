import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";

export const QUIET_TEST_REPORTER = fileURLToPath(new URL("./quiet-test-reporter.mjs", import.meta.url));

export function discoverPhaseTests(root) {
  const discovered = [];
  function visit(directory) {
    for (const entry of fs.readdirSync(directory, { withFileTypes: true })) {
      const absolute = path.join(directory, entry.name);
      if (entry.isDirectory()) visit(absolute);
      else if (entry.isFile() && entry.name.endsWith(".test.mjs")) discovered.push(absolute);
    }
  }
  visit(root);
  return discovered.sort((left, right) => Buffer.from(left).compare(Buffer.from(right)));
}

export function parsePhaseGroup(argv, { phase }) {
  if (!argv || argv.length === 0) return null;
  if (argv.length !== 2 || argv[0] !== "--group" || !/^[a-z0-9][a-z0-9/-]*$/.test(argv[1])) {
    throw new TypeError(`usage: node tests/${phase}/run.mjs [--group <relative-directory>]`);
  }
  return argv[1].replace(/\/$/, "");
}

export function selectPhaseTests(files, { root, group }) {
  if (group == null) return files;
  return files.filter((file) => {
    const relative = path.relative(root, file).replaceAll("\\", "/");
    return relative === `${group}.test.mjs` || relative.startsWith(`${group}/`);
  });
}

export function parseTestOutputMode(env = process.env) {
  const value = String(env?.HEX_TEST_OUTPUT ?? "quiet").trim().toLowerCase();
  if (value === "" || value === "quiet") return "quiet";
  if (value === "machine") return "machine";
  if (value === "verbose" || value === "full") return "verbose";
  throw new TypeError(`HEX_TEST_OUTPUT must be quiet, machine, or verbose; got ${JSON.stringify(value)}`);
}

export function phaseTestConcurrency(env = process.env, availableParallelism = os.availableParallelism()) {
  const override = Number(env?.HEX_PHASE_TEST_CONCURRENCY);
  if (Number.isSafeInteger(override) && override >= 1) return Math.min(16, override);
  const available = Number.isSafeInteger(availableParallelism) && availableParallelism >= 1 ? availableParallelism : 1;
  return Math.max(1, Math.min(4, available - 1));
}

// REG-PHASE-PROOF-DEADLINE: under parallel CPU load these proof queries
// returned "deadline" instead of a verdict. Keep their real production
// deadlines, and run them serially with the other timing-sensitive files.
const DEADLINE_PROOFS = new Set([
  "phase4/issue-8855-fieldindex-shared-imp-owner-dedupe.test.mjs",
  "phase4/binary/issue-8764-legacy-swift-vtable-alias-budget.test.mjs",
  "phase4/binary/issue-8798-macho-objc-region-index.test.mjs",
  "phase4/binary/issue-8811-macho-objc-methlist-body-skip.test.mjs",
  "phase8/substrate/generator-audit.test.mjs",
  "phase8/substrate/proof-target-decisions.test.mjs",
  // Phase 9 calls verifyDeobfuscationCandidate both directly and through
  // browser fixtures. Its default proof budget is only 120 ms.
  "phase9/browser/hardening-cases.test.mjs",
  "phase9/browser/review-cases.test.mjs",
  "phase9/egraph/c4-05-acceptance.test.mjs",
  "phase9/egraph/family-width-matrix.test.mjs",
  // #10277 (REG-PHASE-PROOF-DEADLINE): concurrent tests left the
  // distinct-input check partial (Stage 1 run 52852663561) and the
  // edge fixture unknown instead of refuted. Preserve both deadlines.
  "phase9/egraph/target-input-binding.test.mjs",
  "phase9/verify/edge-feasibility.test.mjs",
  "phase9/memory/expression-input-hardening.test.mjs",
  "phase9/taint/performance.test.mjs",
  "phase9/taint/proof-async-review.test.mjs",
  "phase9/taint/proof-binding.test.mjs",
  "phase9/taint/proof-consumer.test.mjs",
  "phase9/taint/proof-context.test.mjs",
  "phase9/taint/v8-query-lifecycle.test.mjs",
  "phase9/verify/local-closure-review.test.mjs",
  "phase10/debug/issue-8654-remote-packet-pre-admission-budget.test.mjs",
]);

export function isExclusivePhaseTest(file, { root }) {
  const relative = path.relative(root, file).replaceAll("\\", "/");
  return DEADLINE_PROOFS.has(`${path.basename(root)}/${relative}`)
    || relative.startsWith("performance/")
    || relative.includes("/performance/")
    || relative.startsWith("verifier/")
    || relative.includes("/verifier/")
    || /(?:^|\/)benchmark(?:\/|$)/.test(relative)
    || /budget\.test\.mjs$/i.test(relative);
}

function runBatch({ files, concurrency, reporter, cwd, spawn, env }) {
  if (files.length === 0) return null;
  return spawn(process.execPath, ["--test", `--test-reporter=${reporter}`, `--test-concurrency=${concurrency}`, ...files], {
    cwd,
    encoding: "utf8",
    maxBuffer: 512 * 1024 * 1024,
    env,
  });
}

export function runPhaseNodeTests({
  phase,
  root,
  argv = [],
  label = null,
  cwd = path.resolve(root, "../.."),
  spawn = spawnSync,
  env = process.env,
  stdout = process.stdout,
  stderr = process.stderr,
  parallel = false,
}) {
  void label;
  const all = discoverPhaseTests(root);
  if (all.length === 0) throw new Error(`${phase}: no contract tests discovered`);
  const group = parsePhaseGroup(argv, { phase });
  const selected = selectPhaseTests(all, { root, group });
  if (selected.length === 0) throw new Error(`${phase}: group has no discovered tests: ${group}`);

  const outputMode = parseTestOutputMode(env);
  if (outputMode === "verbose") {
    for (const file of selected) {
      stdout.write(`[${phase}] ${path.relative(root, file).replaceAll("\\", "/")}\n`);
    }
  }

  const reporter = outputMode === "verbose" ? "spec" : QUIET_TEST_REPORTER;
  const childEnv = {
    ...env,
    HEX_TEST_REPORTER_MACHINE: outputMode === "machine" ? "1" : "0",
  };
  const requestedConcurrency = parallel ? Math.min(selected.length, phaseTestConcurrency(env)) : 1;
  const batches = [];

  if (requestedConcurrency <= 1) {
    batches.push({ files: selected, concurrency: 1, kind: "serial" });
  } else {
    const ordinary = selected.filter((file) => !isExclusivePhaseTest(file, { root }));
    const exclusive = selected.filter((file) => isExclusivePhaseTest(file, { root }));
    if (ordinary.length > 0) batches.push({ files: ordinary, concurrency: Math.min(requestedConcurrency, ordinary.length), kind: "parallel" });
    if (exclusive.length > 0) batches.push({ files: exclusive, concurrency: 1, kind: "exclusive" });
  }

  const failures = [];
  for (const batch of batches) {
    if (outputMode === "verbose" && batches.length > 1) {
      stdout.write(`[${phase}] ${batch.kind} batch: ${batch.files.length} files, concurrency=${batch.concurrency}\n`);
    }
    const child = runBatch({ files: batch.files, concurrency: batch.concurrency, reporter, cwd, spawn, env: childEnv });
    if (child?.error) throw child.error;
    if (child?.status !== 0) failures.push({ batch, child });
    if (outputMode === "verbose") {
      if (child?.stderr) stderr.write(child.stderr);
      if (child?.stdout) stdout.write(child.stdout);
    } else if (outputMode === "machine") {
      if (child?.stderr) stderr.write(child.stderr);
      if (child?.stdout) stdout.write(child.stdout);
    }
  }

  if (failures.length > 0) {
    if (outputMode === "quiet") {
      for (const { child } of failures) {
        if (child.stderr) stderr.write(child.stderr);
        if (child.stdout) stderr.write(child.stdout);
      }
    }
    stderr.write(`[${phase}] rerun with HEX_TEST_OUTPUT=verbose for full test output.\n`);
    const status = failures.find(({ child }) => child.status != null)?.child.status ?? "signal";
    throw new Error(`${phase}: test runner failed with status ${status}`);
  }

  stdout.write(`${phase}: PASS (${selected.length}/${all.length} discovered test files${group ? `, group ${group}` : ""})\n`);
  return Object.freeze({ selected: selected.length, total: all.length, group });
}
