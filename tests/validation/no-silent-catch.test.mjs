import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

import {
  buildBaselineObject,
  scanSilentCatches,
  scanSourceForSilentCatches,
  tokenizeJs,
  validateSilentCatches,
} from "../../tools/validation/no-silent-catch.mjs";

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");
const SCRIPT_PATH = path.join(REPO_ROOT, "tools/validation/no-silent-catch.mjs");

test("detects empty catch {} and catch (e) {}", () => {
  const src = `
    try { a(); } catch {}
    try { b(); } catch (e) {}
    try { c(); } catch ({ message, code = { x: 1 } }) {}
  `;
  const findings = scanSourceForSilentCatches(src);
  assert.equal(findings.length, 3);
  assert.deepEqual(
    findings.map((f) => f.binding),
    ["optional", "bound", "bound"],
  );
});

test("detects comment-only catch blocks and ignores catch blocks with statements", () => {
  const src = `
    try { a(); } catch { /* ignore */ }
    try { b(); } catch (e) { // noop
    }
    try { c(); } catch (err) {
      /* multi */
      // line
    }
    try { d(); } catch (e) { console.error(e); }
    try { e(); } catch { return false; }
  `;
  const findings = scanSourceForSilentCatches(src);
  assert.equal(findings.length, 3);
  assert.deepEqual(
    findings.map((f) => f.line),
    [2, 3, 5],
  );
});

test("ignores catch {} inside strings, comments, regexes, and template literal text", () => {
  const src = `
    const s1 = 'try {} catch {}';
    const s2 = "try {} catch (e) { /* ignore */ }";
    const s3 = 'escaped \\' try {} catch {} \\'';
    // try {} catch {}
    /*
      try {} catch (e) {}
    */
    const r1 = /try \\{\\} catch \\{\\}/g;
    const r2 = /[\\/]try {} catch {}/i;
    function f(x) {
      if (x) return /catch {}/;
      return x / 2;
    }
    const t1 = \`try {} catch {}\`;
    const t2 = \`outer \${\`inner try {} catch {}\`} tail\`;
    const p = Promise.resolve().catch(() => {});
    const p2 = obj?.catch(() => {});
    const obj2 = { catch: 1 };
    class Foo { bar() {} catch() {} }
  `;
  const findings = scanSourceForSilentCatches(src);
  assert.equal(findings.length, 0);
});

test("detects real catch {} inside template literal ${...} interpolations and after division", () => {
  const src = `
    const x = a / b;
    const msg = \`val=\${(() => { try { return 1; } catch {} })()}\`;
    const nested = \`a \${\`b \${(() => { try { return 2; } catch (e) { // noop
    } })()}\`}\`;
  `;
  const findings = scanSourceForSilentCatches(src);
  assert.equal(findings.length, 2);
});

test("excludes js/vendor/, js/core/hex-engine-wasm.js, and *.generated.js", () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "silent-catch-excl-"));
  try {
    fs.mkdirSync(path.join(tmpDir, "js/vendor"), { recursive: true });
    fs.mkdirSync(path.join(tmpDir, "js/core"), { recursive: true });
    fs.mkdirSync(path.join(tmpDir, "js/userscript"), { recursive: true });
    fs.mkdirSync(path.join(tmpDir, "js/app"), { recursive: true });

    fs.writeFileSync(path.join(tmpDir, "js/vendor/lib.js"), "try {} catch {}\n");
    fs.writeFileSync(path.join(tmpDir, "js/core/hex-engine-wasm.js"), "try {} catch {}\n");
    fs.writeFileSync(path.join(tmpDir, "js/userscript/deployment-identity.generated.js"), "try {} catch {}\n");
    fs.writeFileSync(path.join(tmpDir, "js/app/main.js"), "try {} catch {}\n");

    const scan = scanSilentCatches({ repoRoot: tmpDir, targetDir: "js" });
    assert.equal(scan.totalScannedFiles, 1);
    assert.equal(scan.totalSilentCatches, 1);
    assert.deepEqual(Object.keys(scan.files), ["js/app/main.js"]);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test("ratchet: passes on baseline match, fails when increased, passes with update notice when decreased", () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "silent-catch-ratchet-"));
  try {
    fs.mkdirSync(path.join(tmpDir, "js"), { recursive: true });
    fs.mkdirSync(path.join(tmpDir, "tools/validation"), { recursive: true });

    const fileA = path.join(tmpDir, "js/a.js");
    fs.writeFileSync(fileA, "try { x(); } catch {}\ntry { y(); } catch (e) { /* ok */ }\n");

    // 1. Generate baseline with --update
    const updateRes = spawnSync(process.execPath, [SCRIPT_PATH, "--update", "--root", tmpDir], {
      encoding: "utf8",
    });
    assert.equal(updateRes.status, 0, updateRes.stderr);

    const baselinePath = path.join(tmpDir, "tools/validation/silent-catch-baseline.json");
    const baseline = JSON.parse(fs.readFileSync(baselinePath, "utf8"));
    assert.equal(baseline.totalSilentCatches, 2);
    assert.equal(baseline.files["js/a.js"], 2);

    // 2. Exact match -> PASS (exit 0)
    const passRes = spawnSync(process.execPath, [SCRIPT_PATH, "--root", tmpDir], {
      encoding: "utf8",
    });
    assert.equal(passRes.status, 0, passRes.stderr);
    assert.match(passRes.stdout, /PASS/);

    // 3. Increase -> FAIL (exit 1)
    fs.writeFileSync(
      fileA,
      "try { x(); } catch {}\ntry { y(); } catch (e) { /* ok */ }\ntry { z(); } catch {}\n",
    );
    const failRes = spawnSync(process.execPath, [SCRIPT_PATH, "--root", tmpDir], {
      encoding: "utf8",
    });
    assert.equal(failRes.status, 1);
    assert.match(failRes.stderr, /FAIL/);
    assert.match(failRes.stderr, /js\/a\.js: 2 -> 3 \(\+1\)/);

    // 4. Decrease -> PASS (exit 0) + baseline update guidance
    fs.writeFileSync(fileA, "try { x(); } catch {}\ntry { y(); } catch (e) { log(e); }\n");
    const decRes = spawnSync(process.execPath, [SCRIPT_PATH, "--root", tmpDir], {
      encoding: "utf8",
    });
    assert.equal(decRes.status, 0, decRes.stderr);
    assert.match(decRes.stdout, /PASS/);
    assert.match(decRes.stdout, /--update/);
    assert.match(decRes.stdout, /ベースラインを更新/);

    // Also verify validateSilentCatches API directly
    const val = validateSilentCatches({ repoRoot: tmpDir });
    assert.equal(val.ok, true);
    assert.equal(val.totalDelta, -1);
    assert.equal(val.improvements.length, 1);

    const rebuilt = buildBaselineObject(val.scan);
    assert.equal(rebuilt.totalSilentCatches, 1);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('REG-SILENT-LABEL: moving an old label is safe, adding one or replacing it with another is rejected', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'hex-label-'));
  try {
    fs.mkdirSync(path.join(root, 'js'));
    const write = text => fs.writeFileSync(path.join(root, 'js/test.js'), text);
    const first = "try { op() } catch { recordFallback('test:catch_L3') }";
    write(first);
    const baselinePath = path.join(root, 'baseline.json');
    fs.writeFileSync(baselinePath, JSON.stringify(buildBaselineObject(scanSilentCatches({ repoRoot:root }))));
    const ok = () => validateSilentCatches({ repoRoot:root, baselinePath }).ok;
    write('// recordFallback("test:catch_L9")\n' + first);
    assert.equal(ok(), true);
    write(first + '\n' + first);
    assert.equal(ok(), false);
    write('try { op() } catch { recordFallback(`test:catch_L4`) }');
    assert.equal(ok(), false);
    write('bridge.recordFallback?.("test:catch_L3")');
    assert.equal(ok(), true);
    write('bridge.recordFallback?.("test:catch_L4")');
    assert.equal(ok(), false);
    write('recordFallback(`test:catch_L3${reason}`)');
    assert.equal(ok(), false);
    write('try { op() } catch { recordFallback("test:read") }');
    assert.equal(ok(), true);
  } finally {
    fs.rmSync(root, { recursive:true, force:true });
  }
});

test('REG-SILENT-LABEL: inspect static parts of the first template argument only', () => {
  const labels = [];
  tokenizeJs([
    'recordFallback(`${domain}:catch_L123`);',
    'recordFallback(`test:catch_L4_${reason}`);',
    'recordFallback(`${get({key: `nested${x}`})}:catch_L5:${x}`);',
    'recordFallback(`${"ignore:catch_L6" /* catch_L7 */}:${`inner:catch_L8`}`);',
    'recordFallback("ok", `${domain}:catch_L9`);',
    'recordFallback(`catch_L${line}10`);',
  ].join('\n'), labels);
  assert.deepEqual(labels, ['${…}:catch_L123', 'test:catch_L4_${…}', '${…}:catch_L5:${…}']);
});

test('REG-SILENT-LABEL: optional calls use the same literal quotas', () => {
  const labels = [];
  tokenizeJs([
    'recordFallback?.("a:catch_L1");',
    "bridge.recordFallback?.(/* tag */ 'b:catch_L2');",
    'bridge?.recordFallback?.(`${domain}:catch_L3`);',
    'other?.("ignored:catch_L4"); // recordFallback?.("ignored:catch_L5")',
    'recordFallback?.("ok", "ignored:catch_L6");',
    'const text = "recordFallback?.(\'ignored:catch_L7\')";',
  ].join('\n'), labels);
  assert.deepEqual(labels, ['a:catch_L1', 'b:catch_L2', '${…}:catch_L3']);
});
