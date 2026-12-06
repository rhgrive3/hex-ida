import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

import {
  checkBaselineNotRaised,
  countLines,
  readBaselineFromGitRef,
  scanDecompilerLines,
  validateDecompilerFreeze,
  validateExceptionEntries,
} from "../../tools/validation/decompiler-freeze.mjs";

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");
const SCRIPT_PATH = path.join(REPO_ROOT, "tools/validation/decompiler-freeze.mjs");
const BASELINE_REL = "tools/validation/decompiler-freeze-baseline.json";

function makeFixture(prefix, files) {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  for (const [rel, content] of Object.entries(files)) writeFile(tmpDir, rel, content);
  return tmpDir;
}

function writeFile(root, rel, content) {
  const abs = path.join(root, rel);
  fs.mkdirSync(path.dirname(abs), { recursive: true });
  fs.writeFileSync(abs, content);
}

function lines(n) {
  return Array.from({ length: n }, (_, i) => `const v${i} = ${i};\n`).join("");
}

function run(root, ...args) {
  return spawnSync(process.execPath, [SCRIPT_PATH, "--root", root, ...args], {
    encoding: "utf8",
    env: { ...process.env, GITHUB_BASE_REF: "", GITHUB_EVENT_NAME: "" },
  });
}

function readBaseline(root) {
  return JSON.parse(fs.readFileSync(path.join(root, BASELINE_REL), "utf8"));
}

function writeBaseline(root, baseline) {
  writeFile(root, BASELINE_REL, `${JSON.stringify(baseline, null, 2)}\n`);
}

test("countLines: trailing newline does not add a line; empty file is 0", () => {
  assert.equal(countLines(""), 0);
  assert.equal(countLines("a"), 1);
  assert.equal(countLines("a\n"), 1);
  assert.equal(countLines("a\nb"), 2);
  assert.equal(countLines("a\nb\n\n"), 3);
});

test("scan: counts .js/.mjs/.cjs under js/decompiler only, skips generated files, sorted keys", () => {
  const tmpDir = makeFixture("decomp-freeze-scan-", {
    "js/decompiler/z.js": lines(2),
    "js/decompiler/a/b.mjs": lines(3),
    "js/decompiler/c.cjs": lines(1),
    "js/decompiler/readme.md": lines(50),
    "js/decompiler/tables.generated.js": lines(50),
    "js/decompiler/lib.min.js": lines(50),
    "js/other/outside.js": lines(50),
  });
  try {
    const scan = scanDecompilerLines({ repoRoot: tmpDir });
    assert.deepEqual(Object.keys(scan.files), [
      "js/decompiler/a/b.mjs",
      "js/decompiler/c.cjs",
      "js/decompiler/z.js",
    ]);
    assert.equal(scan.totalLines, 6);
    assert.equal(scan.totalFiles, 3);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test("ratchet: baseline match passes, file growth fails, shrink passes with --update notice", () => {
  const tmpDir = makeFixture("decomp-freeze-ratchet-", {
    "js/decompiler/a.js": lines(10),
    "js/decompiler/b.js": lines(5),
  });
  try {
    const upd = run(tmpDir, "--update");
    assert.equal(upd.status, 0, upd.stderr);
    const baseline = readBaseline(tmpDir);
    assert.equal(baseline.totalLines, 15);
    assert.deepEqual(baseline.files, { "js/decompiler/a.js": 10, "js/decompiler/b.js": 5 });
    assert.deepEqual(baseline.exceptions, []);

    const pass = run(tmpDir);
    assert.equal(pass.status, 0, pass.stderr);
    assert.match(pass.stdout, /PASS: 15 lines across 2 files/);

    // Growth of one file fails even when another file shrinks (total unchanged).
    writeFile(tmpDir, "js/decompiler/a.js", lines(12));
    writeFile(tmpDir, "js/decompiler/b.js", lines(3));
    const grew = run(tmpDir);
    assert.equal(grew.status, 1);
    assert.match(grew.stderr, /js\/decompiler\/a\.js: 10 -> 12 \(\+2\)/);
    assert.doesNotMatch(grew.stderr, /\+ total:/);

    // Shrink passes and asks for a baseline update.
    writeFile(tmpDir, "js/decompiler/a.js", lines(8));
    const shrink = run(tmpDir);
    assert.equal(shrink.status, 0, shrink.stderr);
    assert.match(shrink.stdout, /shrank js\/decompiler\/a\.js: 10 -> 8 \(-2\)/);
    assert.match(shrink.stdout, /--update/);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test("ratchet: a new file fails, and so does total growth", () => {
  const tmpDir = makeFixture("decomp-freeze-newfile-", { "js/decompiler/a.js": lines(4) });
  try {
    assert.equal(run(tmpDir, "--update").status, 0);
    writeFile(tmpDir, "js/decompiler/new-pass.js", lines(1));
    const res = run(tmpDir);
    assert.equal(res.status, 1);
    assert.match(res.stderr, /js\/decompiler\/new-pass\.js: \(new file\) -> 1/);
    assert.match(res.stderr, /\+ total: 4 -> 5 \(\+1\)/);

    const api = validateDecompilerFreeze({ repoRoot: tmpDir });
    assert.equal(api.ok, false);
    assert.deepEqual(api.violations.map((v) => v.kind), ["new-file"]);
    assert.deepEqual(api.totalViolation, { baselineLines: 4, currentLines: 5, delta: 1 });
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test("exception entries with reason and owner allow growth up to maxLines only", () => {
  const tmpDir = makeFixture("decomp-freeze-exception-", { "js/decompiler/a.js": lines(10) });
  try {
    assert.equal(run(tmpDir, "--update").status, 0);
    writeFile(tmpDir, "js/decompiler/a.js", lines(12));
    writeFile(tmpDir, "js/decompiler/bridge.js", lines(3));
    const baseline = readBaseline(tmpDir);
    baseline.exceptions = [
      { target: "js/decompiler/a.js", maxLines: 12, previousLines: 10, reason: "WO-1 bridge shim", owner: "wo1-lead" },
      { target: "js/decompiler/bridge.js", maxLines: 3, previousLines: null, reason: "WASM bridge", owner: "wo1-lead" },
      { target: "total", maxLines: 15, previousLines: 10, reason: "both above", owner: "wo1-lead" },
    ];
    writeBaseline(tmpDir, baseline);

    const pass = run(tmpDir);
    assert.equal(pass.status, 0, pass.stderr);
    assert.match(pass.stdout, /exception js\/decompiler\/a\.js: 12 <= 12 \(owner: wo1-lead\)/);
    assert.match(pass.stdout, /exception total: 15 <= 15/);

    // Beyond the exception ceiling fails again.
    writeFile(tmpDir, "js/decompiler/a.js", lines(13));
    const over = run(tmpDir);
    assert.equal(over.status, 1);
    assert.match(over.stderr, /js\/decompiler\/a\.js: 10 -> 13 \(\+3\)/);
    assert.match(over.stderr, /\+ total: 10 -> 16/);

    // An exception without reason/owner is rejected outright.
    baseline.exceptions[0] = { target: "js/decompiler/a.js", maxLines: 20, reason: "", owner: "" };
    writeBaseline(tmpDir, baseline);
    const invalid = run(tmpDir);
    assert.equal(invalid.status, 1);
    assert.match(invalid.stderr, /exceptions\[0\]\.reason must be a non-empty string/);
    assert.match(invalid.stderr, /exceptions\[0\]\.owner must be a non-empty string/);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test("--update refuses growth; --allow-growth needs --reason and --owner and records an exception", () => {
  const tmpDir = makeFixture("decomp-freeze-update-", { "js/decompiler/a.js": lines(10) });
  try {
    assert.equal(run(tmpDir, "--update").status, 0);
    const before = fs.readFileSync(path.join(tmpDir, BASELINE_REL), "utf8");

    writeFile(tmpDir, "js/decompiler/a.js", lines(11));
    writeFile(tmpDir, "js/decompiler/b.js", lines(2));
    const refused = run(tmpDir, "--update");
    assert.equal(refused.status, 1);
    assert.match(refused.stderr, /refusing to raise baseline numbers/);
    assert.match(refused.stderr, /js\/decompiler\/a\.js: 10 -> 11/);
    assert.match(refused.stderr, /js\/decompiler\/b\.js: \(new\) -> 2/);
    assert.equal(fs.readFileSync(path.join(tmpDir, BASELINE_REL), "utf8"), before);

    const noReason = run(tmpDir, "--update", "--allow-growth", "--owner", "wo1-lead");
    assert.equal(noReason.status, 1);
    assert.match(noReason.stderr, /requires a non-empty --reason and --owner/);
    assert.equal(fs.readFileSync(path.join(tmpDir, BASELINE_REL), "utf8"), before);

    const allowed = run(tmpDir, "--update", "--allow-growth", "--reason", "port pending", "--owner", "wo1-lead");
    assert.equal(allowed.status, 0, allowed.stderr);
    const after = readBaseline(tmpDir);
    assert.equal(after.totalLines, 13);
    assert.deepEqual(after.exceptions, [
      { target: "js/decompiler/a.js", maxLines: 11, previousLines: 10, reason: "port pending", owner: "wo1-lead" },
      { target: "js/decompiler/b.js", maxLines: 2, previousLines: null, reason: "port pending", owner: "wo1-lead" },
      { target: "total", maxLines: 13, previousLines: 10, reason: "port pending", owner: "wo1-lead" },
    ]);
    assert.equal(run(tmpDir).status, 0);

    // A later shrink + plain --update lowers the exception ceiling and drops removed files.
    writeFile(tmpDir, "js/decompiler/a.js", lines(9));
    fs.rmSync(path.join(tmpDir, "js/decompiler/b.js"));
    const lowered = run(tmpDir, "--update");
    assert.equal(lowered.status, 0, lowered.stderr);
    const final = readBaseline(tmpDir);
    assert.deepEqual(final.files, { "js/decompiler/a.js": 9 });
    assert.equal(final.totalLines, 9);
    assert.deepEqual(
      final.exceptions.map((e) => [e.target, e.maxLines]),
      [["js/decompiler/a.js", 9], ["total", 9]],
    );
    writeFile(tmpDir, "js/decompiler/a.js", lines(10));
    assert.equal(run(tmpDir).status, 1);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test("--base: hand-raised baseline numbers fail unless an exception covers them", () => {
  const base = { totalLines: 10, files: { "js/decompiler/a.js": 10 }, exceptions: [] };
  const handEdited = { totalLines: 12, files: { "js/decompiler/a.js": 12 }, exceptions: [] };
  const res = checkBaselineNotRaised(handEdited, base);
  assert.equal(res.ok, false);
  assert.deepEqual(res.raised.map((r) => r.target), ["js/decompiler/a.js", "total"]);

  const newFile = { totalLines: 10, files: { "js/decompiler/a.js": 8, "js/decompiler/n.js": 2 }, exceptions: [] };
  assert.deepEqual(checkBaselineNotRaised(newFile, base).raised.map((r) => r.target), ["js/decompiler/n.js"]);

  const withLedger = {
    ...handEdited,
    exceptions: [
      { target: "js/decompiler/a.js", maxLines: 12, reason: "r", owner: "o" },
      { target: "total", maxLines: 12, reason: "r", owner: "o" },
    ],
  };
  assert.equal(checkBaselineNotRaised(withLedger, base).ok, true);
  assert.equal(checkBaselineNotRaised({ totalLines: 9, files: { "js/decompiler/a.js": 9 } }, base).ok, true);
});

test("rejects malformed line counts in both the working and committed baselines", () => {
  const root = makeFixture("decomp-freeze-counts-", { "js/decompiler/a.js": lines(2) });
  try {
    const execGit = (...args) => {
      const result = spawnSync("git", args, { cwd: root, encoding: "utf8" });
      assert.equal(result.status, 0, result.stderr);
      return result.stdout.trim();
    };
    execGit("init", "-q");
    execGit("config", "user.name", "Fixture");
    execGit("config", "user.email", "fixture@example.test");
    writeBaseline(root, { files: { "js/decompiler/a.js": "1,000" }, totalLines: "1,000" });
    assert.match(validateDecompilerFreeze({ repoRoot: root }).error, /files\[.*a\.js.*\].*safe integer/);
    execGit("add", ".");
    execGit("commit", "-qm", "malformed baseline");
    const sha = execGit("rev-parse", "HEAD");
    assert.match(readBaselineFromGitRef(root, sha).error, /totalLines.*safe integer/);
    assert.equal(readBaselineFromGitRef(root, sha, "does-not-exist.json").baseline, null);
    assert.match(readBaselineFromGitRef(root, sha, "tools/validation").error, /Cannot read/);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("--base: unresolvable base revision fails closed", () => {
  const res = readBaselineFromGitRef(REPO_ROOT, "0".repeat(40));
  assert.equal(res.ok, false);
  assert.match(res.error, /Cannot resolve base revision/);
});

test("validateExceptionEntries rejects duplicates and bad maxLines", () => {
  const problems = validateExceptionEntries([
    { target: "total", maxLines: -1, reason: "r", owner: "o" },
    { target: "total", maxLines: 1, reason: "r", owner: "o" },
  ]);
  assert.ok(problems.some((p) => /maxLines must be a non-negative integer/.test(p)));
  assert.ok(problems.some((p) => /duplicates "total"/.test(p)));
});

test("committed baseline matches js/decompiler/ at HEAD (repo gate passes)", () => {
  const res = validateDecompilerFreeze({ repoRoot: REPO_ROOT });
  assert.equal(res.error, null);
  assert.equal(res.ok, true, JSON.stringify({ violations: res.violations, total: res.totalViolation }));
});


test("PR freeze cannot skip the base comparison when its revision is missing", () => {
  const root = makeFixture("decomp-freeze-pr-base-", { "js/decompiler/a.js": lines(2) });
  try {
    assert.equal(run(root, "--update").status, 0);
    for (const event of ["pull_request", "pull_request_target"]) {
      for (const args of [[], ["--base", ""], ["--base", "   "]]) {
        const result = spawnSync(process.execPath, [SCRIPT_PATH, "--root", root, ...args], {
          encoding: "utf8", env: { ...process.env, GITHUB_BASE_REF: "", GITHUB_EVENT_NAME: event },
        });
        assert.equal(result.status, 1, result.stdout + result.stderr);
        assert.match(result.stderr, /requires a non-empty base revision/);
      }
    }
    assert.equal(run(root, "--base", "").status, 0);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("freeze rejects aggregate line counts inconsistent with per-file counts", () => {
  const root = makeFixture("decomp-freeze-total-", { "js/decompiler/a.js": lines(2) });
  try {
    assert.equal(run(root, "--update").status, 0);
    const baseline = readBaseline(root);
    assert.equal(validateDecompilerFreeze({ repoRoot: root }).ok, true);
    writeBaseline(root, { ...baseline, totalLines: baseline.totalLines + 100 });
    const result = validateDecompilerFreeze({ repoRoot: root });
    assert.equal(result.ok, false);
    assert.match(result.error, /sum of per-file line counts/);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});
