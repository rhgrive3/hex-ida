import { describe, it, after } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { MANIFEST_FILENAME, rewriteIndexHtml } from '../scripts/build-web.mjs';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const REPO_ROOT = path.resolve(__dirname, '..');
const BUILD_SCRIPT = path.join(REPO_ROOT, 'scripts', 'build-web.mjs');

const tempDirs = [];

function makeTempOutDir(label) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), `hex-web-bundle-${label}-`));
  tempDirs.push(dir);
  return dir;
}

function sha256File(filePath) {
  const buf = fs.readFileSync(filePath);
  return {
    bytes: buf.byteLength,
    sha256: crypto.createHash('sha256').update(buf).digest('hex'),
  };
}

after(() => {
  for (const dir of tempDirs) {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

describe('Phase 9b/9c ESM Web Bundle (scripts/build-web.mjs)', () => {
  let outDir1 = null;
  let outDir2 = null;
  let manifest1 = null;
  let manifest2 = null;

  it('builds code-split ESM bundles for js/app.js and js/ux.js into --out-dir', () => {
    outDir1 = makeTempOutDir('run1');
    const stdout = execFileSync(
      process.execPath,
      [BUILD_SCRIPT, '--out-dir', outDir1],
      { cwd: REPO_ROOT, encoding: 'utf8' },
    );
    assert.match(stdout, /\[build-web\] Built 2 entries \+ \d+ chunks/);

    const appPath = path.join(outDir1, 'app.js');
    const uxPath = path.join(outDir1, 'ux.js');
    const chunksDir = path.join(outDir1, 'chunks');
    const manifestPath = path.join(outDir1, MANIFEST_FILENAME);
    const distHtmlPath = path.join(outDir1, 'index.html');

    assert.equal(fs.existsSync(appPath), true, 'dist/app.js must be emitted');
    assert.equal(fs.existsSync(uxPath), true, 'dist/ux.js must be emitted');
    assert.equal(fs.existsSync(chunksDir), true, 'dist/chunks/ directory must be emitted');
    assert.equal(fs.existsSync(manifestPath), true, 'web-bundle-manifest.json must be emitted');
    assert.equal(fs.existsSync(distHtmlPath), true, 'dist/index.html must be emitted');

    const appSrc = fs.readFileSync(appPath, 'utf8');
    const uxSrc = fs.readFileSync(uxPath, 'utf8');
    assert.match(appSrc, /\bimport\b[\s\S]*['"]\.\/chunks\/[^'"]+\.js['"]/, 'app.js must import code-split ESM chunks');
    assert.match(uxSrc, /\bimport\b[\s\S]*['"]\.\/chunks\/[^'"]+\.js['"]/, 'ux.js must import code-split ESM chunks');

    manifest1 = JSON.parse(fs.readFileSync(manifestPath, 'utf8'));
    assert.equal(manifest1.schemaVersion, 1);
    assert.equal(manifest1.format, 'esm');
    assert.equal(manifest1.splitting, true);
    assert.equal(manifest1.bundle, true);
    assert.deepEqual(manifest1.target, ['safari17.4']);
    assert.deepEqual(manifest1.entryPoints, ['js/app.js', 'js/ux.js']);
    assert.equal(manifest1.totals.entryCount, 2);
    assert.ok(manifest1.totals.chunkCount > 0, 'code splitting must emit shared/dynamic chunks');
    assert.match(manifest1.bundleSha256, /^[0-9a-f]{64}$/);

    // Verify every manifest entry matches actual on-disk bytes and SHA-256.
    let sumBytes = 0;
    for (const entry of manifest1.files) {
      assert.match(entry.sha256, /^[0-9a-f]{64}$/, `valid sha256 for ${entry.path}`);
      const fullPath = path.join(outDir1, entry.path);
      assert.equal(fs.existsSync(fullPath), true, `manifest file must exist: ${entry.path}`);
      const actual = sha256File(fullPath);
      assert.equal(entry.bytes, actual.bytes, `byte size match for ${entry.path}`);
      assert.equal(entry.sha256, actual.sha256, `sha256 match for ${entry.path}`);
      sumBytes += entry.bytes;
    }
    assert.equal(manifest1.totals.totalBytes, sumBytes);
    assert.equal(manifest1.totals.fileCount, manifest1.files.length);
  });

  it('rewrites index.html script references to bundled entrypoints without mutating source index.html', () => {
    assert.ok(outDir1, 'first build must have completed');
    const sourceHtml = fs.readFileSync(path.join(REPO_ROOT, 'index.html'), 'utf8');
    const distHtml = fs.readFileSync(path.join(outDir1, 'index.html'), 'utf8');

    // Source index.html must remain unbundled for local development.
    assert.match(sourceHtml, /<script type="module" src="\.\/js\/app\.js"><\/script>/);
    assert.match(sourceHtml, /<script type="module" src="\.\/js\/ux\.js"><\/script>/);

    // dist/index.html must reference bundled ./app.js and ./ux.js instead of ./js/*.js.
    assert.match(distHtml, /<script type="module" src="\.\/app\.js"><\/script>/);
    assert.match(distHtml, /<script type="module" src="\.\/ux\.js"><\/script>/);
    assert.doesNotMatch(distHtml, /src=["']\.\/js\/app\.js["']/);
    assert.doesNotMatch(distHtml, /src=["']\.\/js\/ux\.js["']/);

    // Keep the source's CSP and asset loading policy. The current entrypoint
    // does not request a standalone WASM preload; do not introduce one.
    const cspTag = /<meta\b[^>]*http-equiv="Content-Security-Policy"[^>]*>/;
    assert.ok(sourceHtml.match(cspTag));
    assert.equal(distHtml.match(cspTag)?.[0], sourceHtml.match(cspTag)?.[0]);
    // #10182: ux.css is the one stylesheet link. It imports app.css, inside the
    // same cascade layer as the other older styles; a second, unlayered link to
    // app.css would win over all of them.
    const sheetTags = /<link\b[^>]*\brel="stylesheet"[^>]*>/g;
    assert.deepEqual(distHtml.match(sheetTags), sourceHtml.match(sheetTags));
    assert.deepEqual(distHtml.match(sheetTags), ['<link rel="stylesheet" href="./css/ux.css">']);
    assert.match(fs.readFileSync(path.join(REPO_ROOT, 'css', 'ux.css'), 'utf8'), /@import url\("\.\/app\.css"\) layer\(base\);/);
    const preloadTags = /<link\b[^>]*\brel="(?:module)?preload"[^>]*>/g;
    assert.deepEqual(distHtml.match(preloadTags), sourceHtml.match(preloadTags));
  });

  it('produces byte-identical output and manifest across two independent builds (determinism)', () => {
    assert.ok(outDir1 && manifest1, 'first build must have completed');
    outDir2 = makeTempOutDir('run2');
    execFileSync(
      process.execPath,
      [BUILD_SCRIPT, '--out-dir', outDir2, '--quiet'],
      { cwd: REPO_ROOT, encoding: 'utf8' },
    );

    const rawManifest1 = fs.readFileSync(path.join(outDir1, MANIFEST_FILENAME), 'utf8');
    const rawManifest2 = fs.readFileSync(path.join(outDir2, MANIFEST_FILENAME), 'utf8');
    assert.equal(rawManifest1, rawManifest2, 'web-bundle-manifest.json must be byte-identical across runs');

    manifest2 = JSON.parse(rawManifest2);
    assert.equal(manifest1.bundleSha256, manifest2.bundleSha256, 'bundleSha256 must be deterministic');
    assert.deepEqual(manifest1.files, manifest2.files, 'manifest file list, sizes, and hashes must match');

    // Byte-compare every emitted file across both output directories.
    for (const entry of manifest1.files) {
      const buf1 = fs.readFileSync(path.join(outDir1, entry.path));
      const buf2 = fs.readFileSync(path.join(outDir2, entry.path));
      assert.equal(Buffer.compare(buf1, buf2), 0, `file ${entry.path} must be byte-identical across runs`);
    }
  });

  it('keeps tests/module-boundaries.mjs and tools/validation/module-boundaries.mjs passing against source js/', () => {
    const unitOut = execFileSync(
      process.execPath,
      [path.join(REPO_ROOT, 'tests', 'module-boundaries.mjs')],
      { cwd: REPO_ROOT, encoding: 'utf8' },
    );
    assert.match(unitOut, /All module boundaries unit tests PASS!/);
    assert.doesNotMatch(unitOut, /Module boundaries check: PASS/, "library import must not start the standalone check");

    const repoOut = execFileSync(
      process.execPath,
      [path.join(REPO_ROOT, 'tools', 'validation', 'module-boundaries.mjs')],
      { cwd: REPO_ROOT, encoding: 'utf8' },
    );
    assert.match(repoOut, /Module boundaries check: PASS/);
  });

  it('preserves an explicit asset preload in an HTML rewrite', () => {
    const preload = '<link rel="preload" as="fetch" href="./wasm/hex_engine.wasm" crossorigin>';
    const source = [
      preload,
      '<script type="module" src="./js/app.js"></script>',
      '<script type="module" src="./js/ux.js"></script>',
    ].join('\n');
    const output = rewriteIndexHtml(source);
    assert.equal(output.split('\n')[0], preload);
    assert.match(output, /src="\.\/app\.js"/);
    assert.match(output, /src="\.\/ux\.js"/);
  });

  it('fails closed when index.html is missing expected module script tags', () => {
    assert.throws(
      () => rewriteIndexHtml('<!DOCTYPE html><html><body></body></html>'),
      /Expected exactly 1 module script tag/,
    );
  });
});
